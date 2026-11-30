import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { KALSHI_BASE_URLS } from '@improvedbroccoli/kalshi-sign';
import { CAPS_LIFT_MS, DEFAULT_SETTINGS, type CoreToMain, type CoreToUi } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CatalogWiring } from './catalog-wiring';
import { FEED_GAP_FLOOR_MS, FILL_TIME_TRUST_MS, startCore, type ControlPort, type CoreDeps, type DataPort, type LedgerServiceLike } from './core-control';
import { ClockOffset } from './kalshi/clock-offset';
import { parseExactDecimal } from './kalshi/decimal';
import { syntheticEvent, syntheticMarket, syntheticSeries } from './kalshi/fixtures';
import { parseEventWithMarkets, parseSeries } from './kalshi/parse';
import type { RestLine } from './kalshi/rest-recorder';
import { SYNTHETIC_BASE_URL, type SyntheticKalshi } from './kalshi/synthetic';
import { Priority, TokenBucket } from './kalshi/rate-limiter';
import type { Gateway } from './gateway/gateway';
import type { OneActionClose } from './gateway/one-action-close';
import type { AccountViewService } from './account/account-view';
import type { TicketService } from './ticket/ticket-service';
import { QUIT_WAIT_MS } from './kill-switch/sweep';
import type { OrderStepInput } from './ledger/types';
import type { BookForOrders, LiveWiring, PrivateEvent } from './live-wiring';
import { useTempDir } from './test-support/temp-dir';
import { until } from './test-support/wait';

// The owner's probabilities store is wrapped so a test can make its setup or its start fail, or its stop throw (a real failure is hard to
// cause: the stores make their folders only when they first save). Without a switch it is the real one.
const probabilitiesProbe = vi.hoisted(() => ({ failSetup: false, throwOnStart: false, throwOnStop: false }));
vi.mock('./value/owner-probabilities', async (importOriginal) => {
  const real = await importOriginal<typeof import('./value/owner-probabilities')>();
  return {
    ...real,
    createOwnerProbabilities: (o: Parameters<typeof real.createOwnerProbabilities>[0]) => {
      if (probabilitiesProbe.failSetup) throw new Error('setup failed');
      const owner = real.createOwnerProbabilities(o);
      if (!probabilitiesProbe.throwOnStop && !probabilitiesProbe.throwOnStart) return owner;
      return {
        ...owner,
        start: () => {
          if (probabilitiesProbe.throwOnStart) throw new Error('start failed');
          owner.start();
        },
        stop: () => {
          owner.stop();
          if (probabilitiesProbe.throwOnStop) throw new Error('stop failed');
        },
      };
    },
  };
});

// The event views' account reads are wrapped so a test can count the fills they were told of, and make that call throw. Without a switch they are the real ones.
const accountProbe = vi.hoisted(() => ({ fills: 0, throwOnFill: false }));
vi.mock('./value/account-reads', async (importOriginal) => {
  const real = await importOriginal<typeof import('./value/account-reads')>();
  return {
    ...real,
    createAccountReads: (d: Parameters<typeof real.createAccountReads>[0]) => {
      const reads = real.createAccountReads(d);
      return {
        ...reads,
        onFill: () => {
          accountProbe.fills += 1;
          if (accountProbe.throwOnFill) throw new Error('told of a fill');
          reads.onFill();
        },
      };
    },
  };
});

// The owner's settings store and watchlist store are wrapped so a test can make the start-up reads fail a number of times (a real failure, a file
// held by a scanner, is hard to cause) and count the reads. Without a switch they are the real ones.
const storeProbe = vi.hoisted(() => ({ watchlistFailures: 0, watchlistGets: 0, settingsFailures: 0, settingsGets: 0 }));
vi.mock('./watchlist-store', async (importOriginal) => {
  const real = await importOriginal<typeof import('./watchlist-store')>();
  class ProbedWatchlistStore extends real.WatchlistStore {
    override get(): ReturnType<InstanceType<typeof real.WatchlistStore>['get']> {
      storeProbe.watchlistGets += 1;
      if (storeProbe.watchlistFailures > 0) {
        storeProbe.watchlistFailures -= 1;
        return Promise.reject(new Error('C:\\secret\\watchlists.json is locked'));
      }
      return super.get();
    }
  }
  return { ...real, WatchlistStore: ProbedWatchlistStore };
});
vi.mock('./settings-store', async (importOriginal) => {
  const real = await importOriginal<typeof import('./settings-store')>();
  class ProbedSettingsStore extends real.SettingsStore {
    override get(): ReturnType<InstanceType<typeof real.SettingsStore>['get']> {
      storeProbe.settingsGets += 1;
      if (storeProbe.settingsFailures > 0) {
        storeProbe.settingsFailures -= 1;
        return Promise.reject(new Error('C:\\secret\\settings.json is locked'));
      }
      return super.get();
    }
  }
  return { ...real, SettingsStore: ProbedSettingsStore };
});

// The live module is not the real one here: `live-wiring.ts` has its own tests, and this file checks only how the core wires it. Every test
// gets a stand-in through the `startLive` seam (see `start` below), so no feed, recorder or simulated Kalshi starts.
vi.mock('./live-wiring', () => ({ startLive: () => { throw new Error('the real startLive must not run in these tests'); } }));

// The shutdown is wrapped so a test can count its work, make it never finish (the parent-gone test) and give it a shorter bound than the real
// 4 s (a test that holds a stop up for ever would otherwise wait the full bound). Without a switch it is the real one.
const shutdownProbe = vi.hoisted(() => ({ stops: 0, hang: false, timeoutMs: undefined as number | undefined }));
vi.mock('./shutdown', async (importOriginal) => {
  const real = await importOriginal<typeof import('./shutdown')>();
  return {
    createShutdown: (parts: import('./shutdown').ShutdownParts) =>
      shutdownProbe.hang
        ? () => new Promise<void>(() => undefined)
        : real.createShutdown({
            ...parts,
            timeoutMs: shutdownProbe.timeoutMs ?? parts.timeoutMs,
            stopStorage: () => {
              shutdownProbe.stops += 1;
              return parts.stopStorage();
            },
          }),
  };
});

// The audit log's writer is wrapped so a test can see when the core builds it and stops it (with a note into a shared list), count the rows it is
// given and make its build or its `add` throw (a real one never does). Without a switch it is the real one, counted.
const auditProbe = vi.hoisted(() => ({
  throwOnBuild: false,
  throwOnAdd: false,
  builds: 0,
  adds: 0,
  stops: 0,
  note: undefined as ((what: string) => void) | undefined,
}));
vi.mock('./ledger/audit-writer', async (importOriginal) => {
  const real = await importOriginal<typeof import('./ledger/audit-writer')>();
  return {
    ...real,
    createAuditWriter: (o: Parameters<typeof real.createAuditWriter>[0]) => {
      auditProbe.builds += 1;
      auditProbe.note?.('audit built');
      if (auditProbe.throwOnBuild) throw new Error('build failed');
      const writer = real.createAuditWriter(o);
      return {
        add: (row: Parameters<typeof writer.add>[0]) => {
          auditProbe.adds += 1;
          if (auditProbe.throwOnAdd) throw new Error('add failed');
          writer.add(row);
        },
        pending: () => writer.pending(),
        stop: () => {
          auditProbe.stops += 1;
          auditProbe.note?.('audit stop');
          writer.stop();
        },
      };
    },
  };
});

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
  started = false;
  private message: ((e: { data: unknown }) => void) | undefined;
  private closeHandler: (() => void) | undefined;
  /** How often the core closed this port. */
  closeCalls = 0;
  throwOnClose = false;
  postMessage(message: CoreToUi): void {
    this.posted.push(message);
  }
  close(): void {
    this.closeCalls += 1;
    if (this.throwOnClose) throw new Error('already closed');
  }
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'message' | 'close', listener: ((e: { data: unknown }) => void) | (() => void)): void {
    if (event === 'message') this.message = listener as (e: { data: unknown }) => void;
    else this.closeHandler = listener as () => void;
  }
  start(): void {
    this.started = true;
  }
  /** What the page sends. */
  send(data: unknown): void {
    this.message!({ data });
  }
  closed(): void {
    this.closeHandler!();
  }
  async reply(id: number): Promise<CoreToUi> {
    await until(() => this.posted.some((m) => 'id' in m && m.id === id), `a reply for ${id}`);
    return this.posted.find((m) => 'id' in m && m.id === id)!;
  }
}

/** What the stand-in live module was asked, in order, across all its calls. */
interface FakeLive {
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

function makeFakeLive(): FakeLive {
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
interface FakeCatalog {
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

const REST_CLIENT = { sentinel: 'the REST client' };
const MARKET_READS = { sentinel: 'the market reads' };
const REST_LIMITER = { sentinel: 'the read limiter' };
const ORDER_CLIENT = { sentinel: 'the order client' };
/** What the fill catch-up stand-ins answer to `stats()` (step 10a-ii). */
const CATCH_UP_STATS = { rounds: 0, failed: 0, read: 0, lastOkMs: undefined };

/** What the stand-ins for the order client's builder, and its write queue were given, in order. */
interface FakeWriter {
  stopped: number;
  throwOnStop: boolean;
  stop: () => void;
}
interface FakeOrders {
  clients: Parameters<NonNullable<CoreDeps['createOrderClient']>>[0][];
  writers: FakeWriter[];
  writerOptions: Parameters<NonNullable<CoreDeps['createPriorityWriter']>>[0][];
  /** Makes the builder throw (with a ticker in its message). */
  throwOnClient: boolean;
  createClient: NonNullable<CoreDeps['createOrderClient']>;
  createWriter: NonNullable<CoreDeps['createPriorityWriter']>;
}

function makeFakeOrders(): FakeOrders {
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
interface FakeKeeper {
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

function makeFakeKeeper(): FakeKeeper {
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
interface FakeGateway {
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
interface FakeTicket {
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

function makeFakeTicket(): FakeTicket {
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
interface FakeAccountView {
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

function makeFakeAccountView(): FakeAccountView {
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
interface FakeOneClose {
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

function makeFakeOneClose(): FakeOneClose {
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
interface FakeFlip {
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

function makeFakeFlip(): FakeFlip {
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

function makeFakeGateway(): FakeGateway {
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
interface FakeSweepState {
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
interface FakeSweep {
  builds: Parameters<NonNullable<CoreDeps['createSweep']>>[0][];
  sweeps: FakeSweepState[];
  /** Makes the builder throw (with a ticker in its message). */
  throwOnBuild: boolean;
  /** Called at each `start` and `stop`, first (a test records the order against other stops). */
  onCall?: (call: 'start' | 'stop' | 'nudge' | 'halt') => void;
  create: NonNullable<CoreDeps['createSweep']>;
}

function makeFakeSweep(): FakeSweep {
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

function makeFakeCatalog(): FakeCatalog {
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

const tmp = useTempDir('improvedbroccoli-core-');
let fakeLive: FakeLive;
let fakeCatalog: FakeCatalog;
let fakeOrders: FakeOrders;
let fakeKeeper: FakeKeeper;
let fakeGateway: FakeGateway;
let fakeFlip: FakeFlip;
let fakeOneClose: FakeOneClose;
let fakeTicket: FakeTicket;
let fakeAccountView: FakeAccountView;
let fakeSweep: FakeSweep;
let control: FakeControl;
let logs: string[];
let exit: ReturnType<typeof vi.fn<(code: number) => void>>;

beforeEach(() => {
  control = new FakeControl();
  fakeLive = makeFakeLive();
  fakeCatalog = makeFakeCatalog();
  fakeOrders = makeFakeOrders();
  fakeKeeper = makeFakeKeeper();
  fakeGateway = makeFakeGateway();
  fakeFlip = makeFakeFlip();
  fakeOneClose = makeFakeOneClose();
  fakeTicket = makeFakeTicket();
  fakeAccountView = makeFakeAccountView();
  fakeSweep = makeFakeSweep();
  logs = [];
  exit = vi.fn<(code: number) => void>();
  shutdownProbe.stops = 0;
  shutdownProbe.hang = false;
  shutdownProbe.timeoutMs = undefined;
  probabilitiesProbe.failSetup = false;
  probabilitiesProbe.throwOnStart = false;
  probabilitiesProbe.throwOnStop = false;
  storeProbe.watchlistFailures = 0;
  storeProbe.watchlistGets = 0;
  storeProbe.settingsFailures = 0;
  storeProbe.settingsGets = 0;
});
// Registered after the temp folder's, so it runs first: the core's files are flushed before the folder goes.
afterEach(async () => {
  vi.useRealTimers();
  if (shutdownProbe.hang) return;
  const before = control.count('shutdown-complete');
  control.deliver({ type: 'shutdown' });
  await until(() => control.count('shutdown-complete') > before, 'the shutdown');
});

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
    startLive: fakeLive.start,
    // Neither the real REST client nor the real catalog runs here (the real catalog would sync over the network): `catalog-wiring.ts` and
    // `rest-wiring.ts` have their own tests, and this file checks only how the core wires them.
    createKalshiRest: fakeCatalog.createRest,
    createPerpsRest: () => ({ client: { get: () => new Promise(() => undefined) } as never, limiter: {} as never }), // the perps' list read never answers: no test reads Kalshi
    createMarginFeed: () => ({ setKey: () => undefined, stop: () => undefined }) as never, // no test connects to Kalshi's margin feed
    startCatalog: fakeCatalog.start,
    // Neither the real order client nor its write queue runs here: their own tests cover them.
    createOrderClient: fakeOrders.createClient,
    createPriorityWriter: fakeOrders.createWriter,
    // Nor the real order group's keeper (it would try to make a group on the stand-in client, and keep timers): the block "the order group's keeper" checks the wiring.
    createGroupKeepers: fakeKeeper.create,
    // Nor the real order gateway: its own tests cover it; the block "the order gateway (step 9a)" checks the wiring.
    createGateway: fakeGateway.create,
    // Nor the real never-flip guard (it would read Kalshi's portfolio on a stand-in client): the block "the never-flip guard (step 9d-iii)" checks the wiring.
    createFlipGuard: fakeFlip.create,
    // Nor the real one-action Close: the block "the one-action Close (step 9e-iii)" checks the wiring.
    createOneActionClose: fakeOneClose.create,
    // Nor the real ticket service: the block "the ticket service (ticket-i)" checks the wiring.
    createTicketService: fakeTicket.create,
    // Nor the real account view (step 14): the block "the account view (step 14)" checks the wiring.
    createAccountView: fakeAccountView.create,
    // Nor the real shard funding (it would read cash and the exchange's status on a stand-in client): the block "the shard funding (Kenning's decision 42)" checks the wiring.
    createFunding: () => ({
      assess: async () => ({ kind: 'skip' as const }),
      moveFor: async () => ({ kind: 'moved' as const }),
      start: () => undefined,
      onFill: () => undefined,
      onStopsChanged: () => undefined,
      status: () => ({ state: 'off' }) as never,
      onChange: () => () => undefined,
      stop: () => undefined,
    }),
    // Nor the real sweep (it would cancel on a stand-in client): its own tests cover it; the block "the kill switch's sweep (step 9d-ii)" checks the wiring.
    createSweep: fakeSweep.create,
    // The real account-records reader would start an hourly timer on a stand-in client: it has its own tests; the block "the account records in the core" checks the wiring.
    startAccountRecords: () => ({ start: () => undefined, stop: () => undefined }),
    // Likewise the year-end recorder; the block "the year-end recorder in the core" checks the wiring.
    startYearEnd: () => ({ start: () => undefined, stop: () => undefined }),
    // Likewise the ledger's daily backup schedule (the real one would start a timer on a stand-in ledger); the block "the ledger backups in the core" checks the wiring.
    startLedgerBackups: () => ({ start: () => undefined, stop: () => undefined }),
    // Likewise the order tracker (the real one would write steps into a stand-in ledger); the block "the order tracker in the core" checks the wiring.
    startOrderTracker: () => ({ onPrivate: () => undefined, record: () => undefined, pending: () => 0, holds: () => false, stop: () => undefined }),
    // Likewise the order reconciler (the real one would run timers against a stand-in ledger); the block "the order reconciler in the core" checks the wiring.
    startOrderReconciler: () => ({ start: () => undefined, stop: () => undefined, onLacked: () => undefined, onUpdate: () => undefined, recheck: () => undefined, ready: () => false }),
    // Likewise the fill catch-up (the real one would start a timer on a stand-in ledger and order client); the block "the fill catch-up in the core" checks the wiring.
    startFillCatchUp: () => ({ start: () => undefined, recheck: () => undefined, stop: () => undefined, stats: () => CATCH_UP_STATS }),
    ...over,
  });
}

const init = (over: Record<string, unknown> = {}) =>
  control.deliver({ type: 'init', environment: 'production', latched: false, dataDir: tmp.dir, synthetic: false, ...over });

function attach(): FakePort {
  const port = new FakePort();
  control.deliver({ type: 'attach-data-port' }, [port]);
  return port;
}

describe('the core starting', () => {
  it('says ready with its pid, once', () => {
    start();
    expect(control.posted).toEqual([{ type: 'ready', pid: 777 }]);
  });

  it('answers a ping with a pong carrying the same id', () => {
    start();
    control.deliver({ type: 'ping', id: 5 });
    expect(control.posted.at(-1)).toEqual({ type: 'pong', id: 5 });
  });

  it('ignores a message that is not an object, an unknown type, and the keys and resume messages', () => {
    start();
    control.deliver(null);
    control.deliver('ping');
    control.deliver({ type: 'surprise' });
    control.deliver({ type: 'keys', read: null });
    control.deliver({ type: 'resume' });
    expect(control.posted).toEqual([{ type: 'ready', pid: 777 }]);
  });

  it('reports the heartbeat as diagnostics only when asked for', async () => {
    vi.useFakeTimers();
    start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(control.count('diagnostic')).toBe(0);
    const again = new FakeControl();
    startCore({ control: again, parentPid: 1, exit, heartbeat: true, log: () => undefined, parentProbe: () => undefined, parentWatchMs: 60_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    const line = again.posted.find((m) => m.type === 'diagnostic');
    expect(line).toMatchObject({ type: 'diagnostic', detail: expect.stringContaining('heartbeat: ') });
    again.deliver({ type: 'shutdown' });
    await vi.advanceTimersByTimeAsync(10);
  });
});

describe('init and the owner\'s files', () => {
  it.each([
    ['an unknown environment', { environment: 'staging' }],
    ['the demo environment, which improvedbroccoli does not run', { environment: 'demo' }],
    ['no environment', { environment: undefined }],
    ['an empty data folder', { dataDir: '' }],
    ['a data folder that is not text', { dataDir: 7 }],
    ['a data folder that is not absolute', { dataDir: path.join('relative', 'folder') }],
    ['a latched flag that is not a boolean', { latched: 'yes' }],
    ['no latched flag', { latched: undefined }],
    ['a synthetic flag that is not a boolean', { synthetic: 1 }],
    ['no synthetic flag', { synthetic: undefined }],
  ])('starts nothing for %s, says so without the values, and ends the core with 1', async (_name, over) => {
    start();
    init(over);
    const diag = control.posted.find((m) => m.type === 'diagnostic');
    expect(diag).toEqual({ type: 'diagnostic', detail: 'init refused: a field of the init message is not valid' });
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    // A later init does not repair it: the first one decides.
    init();
    expect(logs.some((l) => l.startsWith('init:'))).toBe(false);
    expect(logs).toContain('init ignored: already decided');
    expect(exit).toHaveBeenCalledTimes(1);
    const port = attach();
    port.send({ type: 'settings-load', id: 1 });
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'settings are not available yet' });
    expect(readdirSync(tmp.dir)).toEqual([]);
  });

  it('answers a settings request before init with an error, and after init with the settings', async () => {
    start();
    const port = attach();
    port.send({ type: 'settings-load', id: 1 });
    expect(await port.reply(1)).toMatchObject({ type: 'error', id: 1 });
    init(); // the channel was attached first: its getters see the files once they exist
    port.send({ type: 'settings-load', id: 2 });
    expect(await port.reply(2)).toEqual({ type: 'settings', id: 2, settings: DEFAULT_SETTINGS });
    expect(port.started).toBe(true);
  });

  it('keeps the watchlists and the followed series in the environment\'s folder, not the data folder', async () => {
    start();
    init({ environment: 'production' });
    const port = attach();
    port.send({ type: 'watchlist-create', id: 2, name: 'Games' });
    expect(await port.reply(2)).toMatchObject({ type: 'watchlists', id: 2 });
    port.send({ type: 'followed-set', id: 3, seriesTicker: 'KXSYNBUSY', follow: true });
    expect(await port.reply(3)).toMatchObject({ type: 'followed', id: 3 });

    expect(existsSync(path.join(tmp.dir, 'production', 'watchlists.json'))).toBe(true);
    expect(existsSync(path.join(tmp.dir, 'production', 'followed-series.json'))).toBe(true);
    expect(existsSync(path.join(tmp.dir, 'watchlists.json'))).toBe(false);
  });

  it('prints the lines sent just before the core ends on its own console (logLocal) and not through the log that goes to main', async () => {
    const local: string[] = [];
    probabilitiesProbe.failSetup = true;
    start({ logLocal: (line) => local.push(line) });
    init();
    expect(local).toEqual(['init failed: the saved files could not be set up']);
    expect(logs).not.toContain('init failed: the saved files could not be set up');
    probabilitiesProbe.failSetup = false;
  });

  it('ends the core with 1 and says so when the files cannot be set up, and serves nothing after', async () => {
    probabilitiesProbe.failSetup = true;
    start();
    init();
    expect(control.posted.find((m) => m.type === 'diagnostic')).toEqual({ type: 'diagnostic', detail: 'init failed: the saved files could not be set up' });
    expect(logs).toContain('init failed: the saved files could not be set up'); // logLocal defaults to log
    expect(exit).toHaveBeenCalledWith(1);
    expect(logs.some((l) => l.startsWith('init:'))).toBe(false);
    probabilitiesProbe.failSetup = false;
    init(); // the failure is final too
    expect(logs).toContain('init ignored: already decided');
    const port = attach();
    port.send({ type: 'settings-load', id: 1 });
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'settings are not available yet' });
  });

  it('ignores a second init, so the environment never changes during a run', async () => {
    start();
    init({ environment: 'production' });
    init({ environment: 'demo' });
    expect(exit).not.toHaveBeenCalled();
    expect(logs).toContain('init ignored: already decided');
    const port = attach();
    port.send({ type: 'watchlist-create', id: 1, name: 'Games' });
    await port.reply(1);
    expect(existsSync(path.join(tmp.dir, 'production', 'watchlists.json'))).toBe(true);
    expect(existsSync(path.join(tmp.dir, 'demo'))).toBe(false);
    expect(logs.filter((l) => l.startsWith('init:'))).toEqual(['init: production']);
  });

  it('answers a request that needs the storage worker with the channel\'s own error', async () => {
    start();
    init();
    const port = attach();
    port.send({ type: 'search', id: 1, text: 'abc', limit: 5 });
    expect(await port.reply(1)).toMatchObject({ type: 'error', id: 1 });
  });

  it('hands the data channel the perp reads, built once for the run on their own client, whose list is read at once (the chart phase)', async () => {
    const asked: unknown[] = [];
    const get = async (path: string) => (asked.push(path), path.endsWith('/orderbook') ? { orderbook: { bids: [['0.500000', '1.00']], asks: [] } } : { markets: [] });
    start({ createPerpsRest: (o) => (asked.push({ ...o, log: undefined }), { client: { get } as never, limiter: {} as never }) });
    init();
    const port = attach();
    port.send({ type: 'perp-book', id: 1, ticker: 'KXBTCPERP' });
    expect(await port.reply(1)).toEqual({ type: 'perp-book-result', id: 1, book: { bids: [[500_000, 100]], asks: [] }, error: null });
    expect(asked).toEqual([{ environment: 'production', synthetic: false, log: undefined }, '/margin/markets', '/margin/markets/KXBTCPERP/orderbook']);
  });
});

describe('the perps account check (decision 32)', () => {
  // A real key: the account keys load the signer, which the margin reads sign with.
  const KEY_ID = 'perps-read-key';
  const PEM = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  it('reads the margin account only once a read key comes, signed with it, logs the fixed lines, and reads again at each keys message', async () => {
    const asked: Array<{ path: string; keyId: string | undefined }> = [];
    const answers: Record<string, unknown> = {
      '/margin/enabled': { enabled: true },
      '/account/limits/perps': { usage_tier: 'basic', read: { refill_rate: 400, bucket_capacity: 400 }, write: { refill_rate: 200, bucket_capacity: 200 }, grants: [] },
      '/margin/fee_tiers': { maker_fee_rates: { KXBTCPERP: 0.0005, KXETHPERP: 0.0005 }, taker_fee_rates: { KXBTCPERP: 0.0012, KXETHPERP: 0.0012 } },
    };
    const get = async (path: string, _q?: unknown, _p?: unknown, auth?: { keyId: string }) => {
      if (!(path in answers)) return { markets: [] };
      asked.push({ path, keyId: auth?.keyId });
      return answers[path];
    };
    start({ createPerpsRest: () => ({ client: { get } as never, limiter: {} as never }) });
    init();
    await new Promise((r) => setTimeout(r, 20));
    expect(asked).toEqual([]); // no read key yet: nothing is signed or read
    control.deliver({ type: 'keys', read: { keyId: KEY_ID, pem: PEM } });
    await until(() => logs.includes('perps: fee rates are read for KXBTCPERP and KXETHPERP'), 'the account check');
    expect(logs).toContain('perps: margin is on for the account');
    expect(logs).toContain('perps: the perps API tier is basic (400 read and 200 write tokens a second)');
    expect(asked).toEqual([
      { path: '/margin/enabled', keyId: KEY_ID },
      { path: '/account/limits/perps', keyId: KEY_ID },
      { path: '/margin/fee_tiers', keyId: KEY_ID },
    ]);
    control.deliver({ type: 'keys', read: { keyId: KEY_ID, pem: PEM } });
    await until(() => asked.length === 6, 'the second run');
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });
  it('builds no margin feed in a simulated run, which would reach Kalshi with the read key', async () => {
    let feeds = 0;
    let perpReads = 0;
    start({
      createPerpsRest: () => ((perpReads += 1), { client: { get: () => new Promise(() => undefined) } as never, limiter: {} as never }),
      createMarginFeed: (() => ((feeds += 1), { setKey: () => undefined, stop: () => undefined })) as never,
    });
    init({ synthetic: true });
    await until(() => perpReads === 1, 'the perp reads, built on the simulated Kalshi');
    control.deliver({ type: 'keys', read: { keyId: KEY_ID, pem: PEM } });
    await new Promise((r) => setTimeout(r, 20));
    expect(feeds).toBe(0);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });

  it('gives the margin feed the read key and each later one, logs only fixed phrases from it, and stops it at the shutdown', async () => {
    const keys: Array<string | null> = [];
    let stops = 0;
    let opts: Record<string, any> = {};
    start({
      createMarginFeed: ((o: Record<string, any>) => {
        opts = o;
        return { setKey: (k: { keyId: string } | null) => void keys.push(k?.keyId ?? null), stop: () => void (stops += 1) };
      }) as never,
    });
    init();
    await new Promise((r) => setTimeout(r, 20));
    expect(keys).toEqual([null]); // built at the start, before any key: it waits
    control.deliver({ type: 'keys', read: { keyId: KEY_ID, pem: PEM } });
    control.deliver({ type: 'keys', read: null });
    expect(keys).toEqual([null, KEY_ID, null]);
    opts.onFill({ ticker: 'SECRETTICKER' }, 'SECRET raw');
    opts.onOrder({ ticker: 'SECRETTICKER' });
    opts.onState('live', 'connected, the account channels are subscribed');
    expect(logs).toContain('perps feed: a fill');
    expect(logs).toContain('perps feed live: connected, the account channels are subscribed');
    expect(logs.filter((l) => l.includes('SECRET'))).toEqual([]);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(stops).toBe(1);
  });
});

describe('the data port', () => {
  it('a new port closes the old channel: the old page gets no more answers, the new one does', async () => {
    start();
    init();
    const first = attach();
    first.send({ type: 'settings-load', id: 1 });
    await first.reply(1);
    const second = attach();
    first.send({ type: 'settings-load', id: 2 });
    second.send({ type: 'settings-load', id: 3 });
    await second.reply(3);
    await new Promise((r) => setTimeout(r, 20));
    expect(first.posted.filter((m) => 'id' in m && m.id === 2)).toEqual([]);
    // the old port's message must not reach the new channel either (without the guard, the new port would answer id 2)
    expect(second.posted.filter((m) => 'id' in m && m.id === 2)).toEqual([]);
    expect(second.started).toBe(true);
  });

  it('closes the port it replaces, and still works when closing it throws', async () => {
    start();
    init();
    const first = attach();
    first.throwOnClose = true;
    const second = attach();
    expect(first.closeCalls).toBe(1);
    expect(second.closeCalls).toBe(0);
    second.send({ type: 'settings-load', id: 1 });
    expect((await second.reply(1)).type).toBe('settings');
  });

  it('a port that closes ends its channel', async () => {
    start();
    init();
    const port = attach();
    port.closed();
    port.send({ type: 'settings-load', id: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(port.posted).toEqual([]);
  });

  it('ignores an attach message that carries no port', () => {
    start();
    control.deliver({ type: 'attach-data-port' });
    expect(control.posted).toEqual([{ type: 'ready', pid: 777 }]);
  });

  it('logs the first 10 dropped messages with their reasons made safe, and counts the rest', async () => {
    start();
    init();
    const port = attach();
    for (let i = 0; i < 15; i += 1) port.send({ type: 'no-such-request\n', id: i });
    // Waits for the lines rather than reading them at once: under a loaded full run the port's messages may not all be handled yet.
    await until(() => logs.filter((l) => l.startsWith('dropped a data-channel message')).length >= 10, 'the dropped lines');
    const dropped = logs.filter((l) => l.startsWith('dropped a data-channel message'));
    expect(dropped).toHaveLength(10);
    expect(dropped.every((l) => !l.includes('\n'))).toBe(true);
  });

  it('says at shutdown how many messages were dropped in all, and says nothing when none were', async () => {
    start();
    init();
    const port = attach();
    for (let i = 0; i < 15; i += 1) port.send({ type: 'no-such-request', id: i });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('dropped 15 data messages in all');

    const quiet = new FakeControl();
    const quietLogs: string[] = [];
    startCore({ control: quiet, parentPid: 1, exit, heartbeat: false, log: (l) => quietLogs.push(l), parentProbe: () => undefined, parentWatchMs: 60_000 });
    quiet.deliver({ type: 'shutdown' });
    await until(() => quiet.count('shutdown-complete') === 1, 'the quiet answer');
    expect(quietLogs.some((l) => l.startsWith('dropped '))).toBe(false);
  });

  it("keeps the owner's data out of every log line", async () => {
    start();
    init();
    const port = attach();
    port.send({ type: 'watchlist-create', id: 1, name: 'ZZSECRETNAME' });
    port.send({ type: 'followed-set', id: 2, seriesTicker: 'KXZZSECRETSERIES', follow: true });
    port.send({ type: 'search', id: 3, text: 'ZZSECRETSEARCH', limit: 5 });
    port.send({ type: 'settings-load', id: 'ZZSECRETID' });
    port.send({ type: 'watchlist-create', id: 4, name: { ZZSECRETKEY: 1 } });
    port.send({ type: 'no-such-request', id: 5, name: 'ZZSECRETNAME' }); // an unknown type is named in the log by design (cut to 30 characters), so it carries no secret here
    port.send({ type: 'followed-set', id: 'ZZSECRETSERIESID', seriesTicker: 'KXZZSECRETSERIES', follow: 'ZZSECRETFLAG' });
    await port.reply(1);
    await port.reply(2);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.filter((l) => l.includes('ZZSECRET'))).toEqual([]);
  });
});

// The storage the core starts at `init` (docs/stopping.md). A stand-in for `startStorage` is handed in, so no
// worker starts here: the storage's own tests cover the worker, and storage-wiring.test.ts the wiring.
describe('the market-data storage', () => {
  type StartOptions = Parameters<NonNullable<CoreDeps['startStorage']>>[0];
  let started: StartOptions[];
  let stops: number; // calls of the handle's stop
  let stopRuns: number; // times the stop's work began (the real handle runs it once however often it is called)
  let stopped: boolean;
  let stopImpl: () => Promise<void>;
  beforeEach(() => {
    started = [];
    stops = 0;
    stopRuns = 0;
    stopped = false;
    stopImpl = async () => {
      await new Promise<void>((r) => setTimeout(r, 50));
      stopped = true;
    };
  });
  const fake: NonNullable<CoreDeps['startStorage']> = (o) => {
    started.push(o);
    let pending: Promise<void> | undefined;
    return {
      service: {} as never,
      stop: () => {
        stops += 1;
        return (pending ??= (stopRuns += 1, stopImpl()));
      },
    };
  };
  const startWithStorage = (over: Partial<CoreDeps> = {}): void => start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fake, ...over });

  it("starts the storage with the init's environment and the shared data folder", () => {
    const environment = 'production' as const;
    startWithStorage();
    expect(started).toEqual([]); // not before init
    init({ environment });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ environment, dataDir: tmp.dir, workerPath: 'storage-worker.cjs' });
  });

  it('starts nothing without a worker path', () => {
    start({ startStorage: fake });
    init();
    expect(started).toEqual([]);
  });

  it('starts nothing for a refused init', () => {
    startWithStorage();
    init({ environment: 'staging' });
    expect(started).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('starts nothing when the saved files could not be set up', () => {
    probabilitiesProbe.failSetup = true;
    startWithStorage();
    init();
    expect(started).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('starts it once: a second init is ignored', () => {
    startWithStorage();
    init({ environment: 'production' });
    init({ environment: 'demo' });
    expect(started).toHaveLength(1);
    expect(started[0]!.environment).toBe('production');
  });

  it('starts nothing for an init that arrives once the shutdown began', async () => {
    startWithStorage();
    control.deliver({ type: 'shutdown' });
    init();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(started).toEqual([]);
    expect(stops).toBe(0);
  });

  it('goes on when the storage cannot be started: says so without the error, and the shutdown still answers', async () => {
    startWithStorage({
      startStorage: () => {
        throw new Error('C:\\Users\\someone\\secret\\marketdata.db is locked');
      },
    });
    init();
    expect(exit).not.toHaveBeenCalled();
    expect(control.posted).toContainEqual({ type: 'storage', ok: false, detail: 'storage could not be started' });
    expect(logs.filter((l) => l.includes('secret'))).toEqual([]);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });

  it('stops the storage at shutdown, once however often it is asked, and the answer waits for it', async () => {
    startWithStorage();
    init();
    control.deliver({ type: 'shutdown' });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'both answers');
    expect(stops).toBe(1);
    expect(stopped).toBe(true);
  });

  it('stops nothing at shutdown when no storage was started', async () => {
    startWithStorage();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(stops).toBe(0);
  });

  it("completes the shutdown, with the owner's files saved, within the bound while the storage's stop hangs", async () => {
    stopImpl = () => new Promise<void>(() => undefined);
    startWithStorage();
    init();
    const port = attach();
    port.send({ type: 'watchlist-create', id: 1, name: 'Games' });
    const t0 = Date.now();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer', 8000);
    expect(stops).toBe(1);
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(existsSync(path.join(tmp.dir, 'production', 'watchlists.json'))).toBe(true);
  }, 12_000);

  it('hands the wiring exactly the worker path the core was given', () => {
    startWithStorage({ storageWorkerPath: path.join(path.sep, 'app', 'resources', 'storage-worker.cjs') });
    init();
    expect(started[0]!.workerPath).toBe(path.join(path.sep, 'app', 'resources', 'storage-worker.cjs'));
  });

  it('stops the recorder to its end before it begins to stop the storage', async () => {
    const order: string[] = [];
    stopImpl = async () => {
      order.push('storage stop begins');
      await new Promise<void>((r) => setTimeout(r, 10));
      order.push('storage stop ends');
    };
    startWithStorage({
      stopRecorder: async () => {
        order.push('recorder stop begins');
        await new Promise<void>((r) => setTimeout(r, 40));
        order.push('recorder stop ends');
      },
    });
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(order).toEqual(['recorder stop begins', 'recorder stop ends', 'storage stop begins', 'storage stop ends']);
  });

  it('still stops the storage when the recorder cannot be stopped cleanly', async () => {
    startWithStorage({
      stopRecorder: async () => {
        throw new Error('recorder failed');
      },
    });
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(stops).toBe(1);
    expect(logs).toContain('the recorder could not be stopped cleanly');
  });

  it('stops a storage that was started when a later step of init throws, and the shutdown waits for that same stop', async () => {
    probabilitiesProbe.throwOnStart = true;
    startWithStorage();
    init();
    expect(started).toHaveLength(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(stopRuns).toBe(1); // stopped at once, not left to a shutdown that may never come
    expect(stopped).toBe(false); // (its work takes a while)
    // The owner's files are not set up, yet the shutdown still waits for the storage's stop to end.
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(stopped).toBe(true);
    expect(stopRuns).toBe(1);
  });

  it('hands the wiring the means to tell main', () => {
    startWithStorage({
      startStorage: (o) => {
        o.toMain({ type: 'storage', ok: true, detail: 'storage writer ready' });
        return fake(o);
      },
    });
    init();
    expect(control.posted).toContainEqual({ type: 'storage', ok: true, detail: 'storage writer ready' });
  });
});

// The live module the core starts at `init` (the plan's live feed, part 4b): a stand-in is handed in through the `startLive` seam.
describe('the live module', () => {
  const PEM = '-----BEGIN PRIVATE KEY-----\nZZSECRETPEMBODY\n-----END PRIVATE KEY-----';
  const KEY_ID = 'ZZSECRETKEYID-0000-1111';

  it("starts with the init's environment, the shared data folder and the synthetic flag, and not before init", () => {
    const environment = 'production' as const;
    start();
    expect(fakeLive.started).toEqual([]);
    init({ environment, synthetic: true });
    expect(fakeLive.started).toHaveLength(1);
    expect(fakeLive.started[0]).toMatchObject({ environment, dataDir: tmp.dir, synthetic: true });
    expect(typeof fakeLive.started[0]!.log).toBe('function');
    expect(typeof fakeLive.started[0]!.toMain).toBe('function');
  });

  it('passes a synthetic flag of false as false', () => {
    start();
    init({ synthetic: false });
    expect(fakeLive.started[0]!.synthetic).toBe(false);
  });

  it('hands the module the means to tell main', () => {
    start();
    init();
    fakeLive.started[0]!.toMain({ type: 'diagnostic', detail: 'from live' });
    expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'from live' });
  });

  it('starts nothing for a refused init', () => {
    start();
    init({ environment: 'staging' });
    expect(fakeLive.started).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('starts nothing when the saved files could not be set up', () => {
    probabilitiesProbe.failSetup = true;
    start();
    init();
    expect(fakeLive.started).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("starts nothing when the owner's probabilities store cannot start, so a failed init never starts the raw recorder", async () => {
    probabilitiesProbe.throwOnStart = true;
    start();
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(fakeLive.started).toEqual([]);
    expect(fakeLive.calls).toEqual([]);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLive.calls).toEqual([]);
  });

  it('starts nothing for an init that arrives once the shutdown began', async () => {
    start();
    control.deliver({ type: 'shutdown' });
    init();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLive.started).toEqual([]);
    expect(fakeLive.calls).toEqual([]);
  });

  it('starts once: a second init is ignored', () => {
    start();
    init({ environment: 'production' });
    init({ environment: 'demo' });
    expect(fakeLive.started).toHaveLength(1);
    expect(fakeLive.started[0]!.environment).toBe('production');
  });

  it('goes on when the module cannot start: says so without the error, serves no live data, and the shutdown still answers', async () => {
    fakeLive.failStart = true;
    start();
    init();
    expect(exit).not.toHaveBeenCalled();
    expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'the live feed could not be started' });
    expect(logs.filter((l) => l.includes('secret'))).toEqual([]);
    expect(JSON.stringify(control.posted)).not.toContain('secret');
    control.deliver({ type: 'keys', read: { keyId: KEY_ID, pem: PEM } });
    control.deliver({ type: 'resume' });
    const port = attach();
    port.send({ type: 'live-subscribe', id: 1, ticker: 'KXTEST', periodMinutes: 60, book: false });
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'live data is not available' });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLive.calls).toEqual([]);
  });

  describe('keys and resume', () => {
    const read = { keyId: KEY_ID, pem: PEM };

    it('ignores keys and resume before init', () => {
      start();
      control.deliver({ type: 'keys', read });
      control.deliver({ type: 'resume' });
      expect(fakeLive.calls).toEqual([]);
    });

    it('ignores keys and resume after a refused init', () => {
      start();
      init({ environment: 'staging' });
      control.deliver({ type: 'keys', read });
      control.deliver({ type: 'resume' });
      expect(fakeLive.calls).toEqual([]);
    });

    it('ignores keys and resume after an init that failed, although the module had started', () => {
      fakeLive.throwOnFeedListen = true;
      start();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(fakeLive.started).toHaveLength(1);
      fakeLive.calls.length = 0;
      control.deliver({ type: 'keys', read });
      control.deliver({ type: 'resume' });
      expect(fakeLive.calls).not.toContain('setReadKey');
      expect(fakeLive.calls).not.toContain('resume');
    });

    it('hands exactly the read field of keys to the module after a good init, and null as null', () => {
      start();
      init();
      const msg = { type: 'keys', read };
      control.deliver(msg);
      expect(fakeLive.readKeys).toHaveLength(1);
      expect(fakeLive.readKeys[0]).toBe(read);
      control.deliver({ type: 'keys', read: null });
      expect(fakeLive.readKeys[1]).toBeNull();
    });

    it('resumes the feed after a good init', () => {
      start();
      init();
      control.deliver({ type: 'resume' });
      control.deliver({ type: 'resume' });
      expect(fakeLive.calls).toEqual(['resume', 'resume']);
    });

    it('ignores keys and resume once the shutdown began', async () => {
      start();
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'keys', read });
      control.deliver({ type: 'resume' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLive.calls).not.toContain('setReadKey');
      expect(fakeLive.calls).not.toContain('resume');
    });

    it('keeps the key out of every log line and every message to main', async () => {
      start();
      init();
      control.deliver({ type: 'keys', read });
      control.deliver({ type: 'keys', read: { keyId: KEY_ID, pem: 42 } });
      control.deliver({ type: 'resume' });
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'keys', read });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      const all = JSON.stringify([logs, control.posted]);
      expect(all).not.toContain('ZZSECRET');
      expect(all).not.toContain('PRIVATE KEY');
    });

    it('keeps the key out of the log when the module throws on it', () => {
      fakeLive.throwOnSetReadKey = true;
      start();
      init();
      control.deliver({ type: 'keys', read });
      expect(logs).toContain('a control message failed: keys');
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });
  });

  describe('the data channel gets the hub', () => {
    it('for a port that attached after init', async () => {
      start();
      init();
      expect(fakeLive.feedListeners).toBe(0);
      const port = attach();
      expect(fakeLive.feedListeners).toBe(1); // the channel built with the hub listens for the feed's state
      port.send({ type: 'live-subscribe', id: 4, ticker: 'KXTEST', periodMinutes: 60, book: false });
      await until(() => fakeLive.hubSubscribes.includes(4), 'the hub subscribe');
    });

    it('for a port that attached before init: it is served by the hub once init comes', async () => {
      start();
      const port = attach();
      port.send({ type: 'live-subscribe', id: 1, ticker: 'KXTEST', periodMinutes: 60, book: false });
      expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'live data is not available' }); // no hub yet
      expect(fakeLive.feedListeners).toBe(0);
      init();
      expect(fakeLive.feedListeners).toBe(1);
      port.send({ type: 'live-subscribe', id: 2, ticker: 'KXTEST', periodMinutes: 60, book: false });
      await until(() => fakeLive.hubSubscribes.includes(2), 'the hub subscribe');
      // and the page still gets its owner's files from the same port
      port.send({ type: 'settings-load', id: 3 });
      expect((await port.reply(3)).type).toBe('settings');
    });

    it('builds the channel again at init, and the port closing ends the new one', async () => {
      start();
      const port = attach();
      init();
      expect(fakeLive.feedListeners).toBe(1); // the first channel had no hub, so only the new one listens
      port.closed(); // the page's port closes: the channel built at init ends with it
      expect(fakeLive.feedListenersEnded).toBe(1);
      port.send({ type: 'settings-load', id: 1 });
      await new Promise((r) => setTimeout(r, 20));
      expect(port.posted).toEqual([]);
    });

    it('a port that closed before init gets no channel built on it at init', async () => {
      start();
      const port = attach();
      port.closed();
      init();
      expect(fakeLive.feedListeners).toBe(0); // no channel with the hub was built on the dead port
      port.send({ type: 'settings-load', id: 1 });
      await new Promise((r) => setTimeout(r, 20));
      expect(port.posted).toEqual([]);
      // a page that attaches afterwards is served as usual
      const next = attach();
      next.send({ type: 'settings-load', id: 2 });
      expect((await next.reply(2)).type).toBe('settings');
      expect(fakeLive.feedListeners).toBe(1);
    });

    it('a late close of a replaced port leaves the new channel working', async () => {
      start();
      init();
      const first = attach();
      const second = attach();
      first.closed();
      second.send({ type: 'settings-load', id: 1 });
      expect((await second.reply(1)).type).toBe('settings');
    });

    it('gives no hub for a refused init', async () => {
      start();
      init({ environment: 'staging' });
      const port = attach();
      expect(fakeLive.feedListeners).toBe(0);
      port.send({ type: 'live-subscribe', id: 1, ticker: 'KXTEST', periodMinutes: 60, book: false });
      expect(await port.reply(1)).toMatchObject({ type: 'error', id: 1 });
      expect(fakeLive.hubSubscribes).toEqual([]);
    });
  });

  describe('at shutdown', () => {
    it('stops the feed in the synchronous step, once however often it is asked, then awaits the stop within the bound', async () => {
      let stopEnded = false;
      fakeLive.stopImpl = async () => {
        await new Promise<void>((r) => setTimeout(r, 50));
        stopEnded = true;
      };
      start();
      init();
      const port = attach();
      port.send({ type: 'settings-load', id: 1 });
      await port.reply(1);
      control.deliver({ type: 'shutdown' });
      // the synchronous step has run by the time the shutdown call returns, before any await
      expect(fakeLive.calls).toEqual(['stopSync', 'stop']);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'both answers');
      expect(stopEnded).toBe(true);
      expect(fakeLive.calls).toEqual(['stopSync', 'stop']);
    });

    it('stops the feed before the channel closes', async () => {
      start();
      init();
      attach();
      control.deliver({ type: 'shutdown' });
      expect(fakeLive.endedAtStopSync).toBe(0); // the channel's feed listener was still there
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLive.feedListenersEnded).toBe(1); // and it ended after
    });

    it('still closes the channel and stops the module when stopSync throws', async () => {
      fakeLive.throwOnStopSync = true;
      start();
      init();
      const port = attach();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLive.calls).toEqual(['stopSync', 'stop']);
      expect(logs).toContain('the live feed could not be stopped cleanly');
      port.send({ type: 'settings-load', id: 1 });
      await new Promise((r) => setTimeout(r, 20));
      expect(port.posted).toEqual([]);
    });

    it('still answers when stop rejects', async () => {
      fakeLive.stopImpl = () => Promise.reject(new Error('flush failed'));
      start();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs).toContain('the live module could not be stopped cleanly');
    });

    it("completes the shutdown, with the owner's files saved, within the bound while the live stop hangs", async () => {
      shutdownProbe.timeoutMs = 1000; // the bound's own length is tested with the storage's stop (above) and in shutdown.test.ts
      fakeLive.stopImpl = () => new Promise<void>(() => undefined);
      start();
      init();
      const port = attach();
      port.send({ type: 'watchlist-create', id: 1, name: 'Games' });
      const t0 = Date.now();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer', 3000);
      expect(Date.now() - t0).toBeLessThan(2500);
      expect(existsSync(path.join(tmp.dir, 'production', 'watchlists.json'))).toBe(true);
    });

    it("does not let a hanging live stop hold up the storage's stop", async () => {
      shutdownProbe.timeoutMs = 300;
      let storageStops = 0;
      start({
        storageWorkerPath: 'storage-worker.cjs',
        startStorage: () => ({
          service: {} as never,
          stop: () => {
            storageStops += 1;
            return Promise.resolve();
          },
        }),
      });
      fakeLive.stopImpl = () => new Promise<void>(() => undefined);
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => storageStops === 1, 'the storage stop');
      await until(() => control.count('shutdown-complete') === 1, 'the answer', 3000); // the bound ends the wait for the live stop
    });

    it('stops nothing when init never came', async () => {
      start();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLive.calls).toEqual([]);
    });

    // Where the answer stands against the end of a slow live stop: recorded as the order of two events, so it doesn't rest on timing luck.
    function recordOrder(): string[] {
      const order: string[] = [];
      const post = control.postMessage.bind(control);
      control.postMessage = (m) => {
        if (m.type === 'shutdown-complete') order.push('answer');
        post(m);
      };
      fakeLive.stopImpl = async () => {
        await new Promise<void>((r) => setTimeout(r, 200));
        order.push('live stop ends');
      };
      return order;
    }

    it("the answer waits for a slow live stop, with the owner's files set up", async () => {
      const order = recordOrder();
      start();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(order).toEqual(['live stop ends', 'answer']);
    });

    it("the answer waits for a slow live stop, with no owner's files (a failed init), and within the bound", async () => {
      const order = recordOrder();
      fakeLive.throwOnFeedListen = true;
      start();
      attach(); // its channel is built again at init, with the hub, and that throws: no files, but the module had started
      init();
      expect(exit).toHaveBeenCalledWith(1);
      const t0 = Date.now();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(order).toEqual(['live stop ends', 'answer']);
      expect(Date.now() - t0).toBeLessThan(3000);
    });

    it('stops a module that started when a later step of init throws, and the shutdown shares those stops', async () => {
      fakeLive.throwOnFeedListen = true;
      start();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeLive.calls).toEqual(['stopSync', 'stop']); // at once, not left to a shutdown that may never come
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLive.calls).toEqual(['stopSync', 'stop']); // and not twice
    });
  });
});

// The derived recorder's side of the core (the plan's live feed, part 5b): what the live module is given and told, and how the recorder stops
// ahead of the storage. The live module and the storage are stand-ins.
describe('the derived recorder', () => {
  type StartOptions = Parameters<NonNullable<CoreDeps['startStorage']>>[0];
  const API = { sentinel: 'the store api' };
  let storageStarts: StartOptions[];
  let order: string[];
  let storageStopImpl: () => Promise<void>;
  beforeEach(() => {
    storageStarts = [];
    order = [];
    storageStopImpl = async () => undefined;
  });
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = (o) => {
    storageStarts.push(o);
    return {
      service: { api: API } as never,
      stop: () => {
        order.push('storage stop begins');
        return storageStopImpl().then(() => {
          order.push('storage stop ends');
        });
      },
    };
  };
  const startWithStorage = (over: Partial<CoreDeps> = {}): void => start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, ...over });
  const writerReady = (): void => storageStarts[0]!.onWriterReady!();
  const seedWatchlists = (lists: { name: string; items: { ticker: string; record: boolean }[] }[]): void => {
    mkdirSync(path.join(tmp.dir, 'production'), { recursive: true });
    writeFileSync(path.join(tmp.dir, 'production', 'watchlists.json'), JSON.stringify({ version: 1, lists }));
  };

  describe('the storage handed to the live module', () => {
    it("gives the live module the storage's market-data api", () => {
      startWithStorage();
      init();
      expect(fakeLive.started[0]!.storeApi).toBe(API);
    });

    it('gives it none when no storage was started', () => {
      start();
      init();
      expect(fakeLive.started).toHaveLength(1);
      expect(fakeLive.started[0]!.storeApi).toBeUndefined();
    });

    it('gives it none when the storage could not be started', () => {
      startWithStorage({
        startStorage: () => {
          throw new Error('no storage');
        },
      });
      init();
      expect(fakeLive.started[0]!.storeApi).toBeUndefined();
    });
  });

  describe('the writer becoming ready', () => {
    it('hands the wiring a callback for the writer', () => {
      startWithStorage();
      init();
      expect(typeof storageStarts[0]!.onWriterReady).toBe('function');
    });

    it('tells the live module when the writer is ready after the module started, at every ready', () => {
      startWithStorage();
      init();
      expect(fakeLive.storageReadyCalls).toBe(0);
      writerReady();
      expect(fakeLive.storageReadyCalls).toBe(1);
      writerReady(); // a restarted writer
      expect(fakeLive.storageReadyCalls).toBe(2);
    });

    it('tells the module once, as soon as it exists, when the writer was ready before it started', () => {
      startWithStorage({
        startStorage: (o) => {
          const handle = fakeStorage(o);
          o.onWriterReady!(); // the writer reports ready while the storage is still being started, before the live module exists
          return handle;
        },
      });
      init();
      expect(fakeLive.started).toHaveLength(1);
      expect(fakeLive.storageReadyCalls).toBe(1);
    });

    it('does not tell a module that never started', () => {
      fakeLive.failStart = true;
      startWithStorage();
      init();
      expect(() => writerReady()).not.toThrow();
      expect(fakeLive.started).toEqual([]);
    });

    it('does not tell the module once the shutdown began', async () => {
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      writerReady();
      expect(fakeLive.storageReadyCalls).toBe(0);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('does not tell the module after an init that failed once it had started', () => {
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      writerReady();
      expect(fakeLive.storageReadyCalls).toBe(0);
    });

    it('survives a module that throws when told, at the writer and at the start', () => {
      startWithStorage({
        startStorage: (o) => {
          const handle = fakeStorage(o);
          o.onWriterReady!();
          return handle;
        },
        startLive: (o) => {
          const wiring = fakeLive.start(o);
          wiring.storageReady = () => {
            throw new Error('not ready');
          };
          return wiring;
        },
      });
      init();
      expect(exit).not.toHaveBeenCalled();
      expect(() => writerReady()).not.toThrow();
      expect(logs).toContain('the live module could not be told the storage is ready');
    });
  });

  describe('the settings and the watchlist flags', () => {
    it('forwards the settings to the live module after a load and after a save', async () => {
      writeFileSync(path.join(tmp.dir, 'settings.json'), 'this is not json'); // a damaged file: the store's load comes with a notice
      start();
      init();
      await until(() => fakeLive.settingsGiven.length === 1, 'the start-up send'); // the one read at start comes first
      const port = attach();
      port.send({ type: 'settings-load', id: 1 });
      const loaded = await port.reply(1);
      expect(loaded).toMatchObject({ type: 'settings' });
      expect(fakeLive.settingsGiven).toHaveLength(2);
      expect(fakeLive.settingsGiven[1]!.settings).toEqual(DEFAULT_SETTINGS);
      // the store's notice (the file was damaged) goes on with them, the same one the page is told
      expect((loaded as { notice?: string }).notice).toBeDefined();
      expect(fakeLive.settingsGiven[1]!.notice).toBe((loaded as { notice?: string }).notice);
      const changed = { ...DEFAULT_SETTINGS, snapshotIntervalSec: 120 };
      port.send({ type: 'settings-save', id: 2, settings: changed });
      await port.reply(2);
      expect(fakeLive.settingsGiven).toHaveLength(3);
      expect(fakeLive.settingsGiven[2]!.settings).toEqual(changed);
    });

    it('forwards the recorded markets after a watchlist change, and not for a rename or a created list', async () => {
      start();
      init();
      await until(() => fakeLive.recordedGiven.length === 1, 'the start-up send');
      const port = attach();
      port.send({ type: 'watchlist-add', id: 1, list: 'Watchlist', ticker: 'KXA-1' });
      await port.reply(1);
      expect(fakeLive.recordedGiven.at(-1)).toEqual([]);
      port.send({ type: 'watchlist-record', id: 2, list: 'Watchlist', ticker: 'KXA-1', record: true });
      await port.reply(2);
      expect(fakeLive.recordedGiven.at(-1)).toEqual(['KXA-1']);
      const sent = fakeLive.recordedGiven.length;
      port.send({ type: 'watchlist-create', id: 3, name: 'Other' });
      await port.reply(3);
      port.send({ type: 'watchlist-rename', id: 4, name: 'Other', newName: 'Others' });
      await port.reply(4);
      port.send({ type: 'watchlist-visible', id: 5, name: 'Others', visible: false });
      await port.reply(5);
      expect(fakeLive.recordedGiven).toHaveLength(sent);
    });

    // A change the page asked for before the quit, still being saved when it began, is saved and answered, but the live module is no longer told.
    it('does not tell the module about a watchlist change that was still under way when the shutdown began', async () => {
      start();
      init();
      await until(() => fakeLive.recordedGiven.length === 1, 'the start-up send');
      const port = attach();
      port.send({ type: 'watchlist-add', id: 1, list: 'Watchlist', ticker: 'KXA-1' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.recordedGiven).toHaveLength(1);
    });

    it('does not tell the module about a settings save that was still under way when the shutdown began', async () => {
      start();
      init();
      await until(() => fakeLive.settingsGiven.length === 1, 'the start-up send');
      const port = attach();
      port.send({ type: 'settings-save', id: 1, settings: { ...DEFAULT_SETTINGS, snapshotIntervalSec: 120 } });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.settingsGiven).toHaveLength(1);
    });

    it('a live module that throws on either does not fail the request', async () => {
      start();
      init();
      await until(() => fakeLive.recordedGiven.length === 1 && fakeLive.settingsGiven.length === 1, 'the start-up sends');
      fakeLive.throwOnForward = true;
      const port = attach();
      port.send({ type: 'settings-load', id: 1 });
      expect(await port.reply(1)).toMatchObject({ type: 'settings' });
      port.send({ type: 'watchlist-load', id: 2 });
      expect(await port.reply(2)).toMatchObject({ type: 'watchlists' });
      expect(fakeLive.settingsGiven).toHaveLength(2);
      expect(fakeLive.recordedGiven).toHaveLength(2);
    });

    it('forwards nothing before init, and forwards once init is good (through the rebuilt channel)', async () => {
      start();
      const port = attach();
      port.send({ type: 'settings-load', id: 1 });
      await port.reply(1); // an error answer: the owner's files are not there yet
      expect(fakeLive.settingsGiven).toEqual([]);
      expect(fakeLive.recordedGiven).toEqual([]);
      init();
      await until(() => fakeLive.settingsGiven.length === 1, 'the start-up send');
      port.send({ type: 'settings-load', id: 2 });
      await port.reply(2);
      expect(fakeLive.settingsGiven).toHaveLength(2);
    });

    it('forwards nothing once the shutdown began', async () => {
      start();
      init();
      await until(() => fakeLive.recordedGiven.length === 1 && fakeLive.settingsGiven.length === 1, 'the start-up sends');
      const port = attach();
      control.deliver({ type: 'shutdown' });
      port.send({ type: 'settings-load', id: 1 });
      port.send({ type: 'watchlist-load', id: 2 });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      await new Promise((r) => setTimeout(r, 20));
      expect(fakeLive.settingsGiven).toHaveLength(1);
      expect(fakeLive.recordedGiven).toHaveLength(1);
    });

    it('forwards nothing when the live module could not start', async () => {
      fakeLive.failStart = true;
      start();
      init();
      const port = attach();
      port.send({ type: 'settings-load', id: 1 });
      expect(await port.reply(1)).toMatchObject({ type: 'settings' });
      port.send({ type: 'watchlist-load', id: 2 });
      expect(await port.reply(2)).toMatchObject({ type: 'watchlists' });
      expect(fakeLive.settingsGiven).toEqual([]);
      expect(fakeLive.recordedGiven).toEqual([]);
    });
  });

  describe('the markets already flagged Record, at init', () => {
    it("are sent to the live module once, from the watchlist store's own list of them", async () => {
      seedWatchlists([
        { name: 'Watchlist', items: [{ ticker: 'KXA-1', record: true }, { ticker: 'KXB-2', record: false }] },
        { name: 'More', items: [{ ticker: 'KXA-1', record: true }, { ticker: 'KXC-3', record: true }] },
      ]);
      start();
      expect(fakeLive.recordedGiven).toEqual([]); // not before init
      init();
      await until(() => fakeLive.recordedGiven.length >= 1, 'the initial recorded markets');
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.recordedGiven).toEqual([['KXA-1', 'KXC-3']]);
    });

    it('sends an empty list when nothing is flagged', async () => {
      start();
      init();
      await until(() => fakeLive.recordedGiven.length >= 1, 'the initial recorded markets');
      expect(fakeLive.recordedGiven).toEqual([[]]);
    });

    it('are not sent when the live module did not start', async () => {
      fakeLive.failStart = true;
      start();
      init();
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.recordedGiven).toEqual([]);
    });

    it('are not sent when the shutdown began before the read ended', async () => {
      start();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.recordedGiven).toEqual([]);
    });

    it('are not sent for a refused init', async () => {
      start();
      init({ environment: 'staging' });
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.recordedGiven).toEqual([]);
    });

    it('are read again after a read that failed, and sent once when a read works, with one fixed line in the log', async () => {
      storeProbe.watchlistFailures = 2;
      seedWatchlists([{ name: 'Watchlist', items: [{ ticker: 'KXA-1', record: true }] }]);
      start({ startupRetryDelayMs: () => 5 });
      init();
      await until(() => fakeLive.recordedGiven.length === 1, 'the markets after the retries');
      await new Promise((r) => setTimeout(r, 40));
      expect(fakeLive.recordedGiven).toEqual([['KXA-1']]);
      expect(storeProbe.watchlistGets).toBe(3);
      expect(logs.filter((l) => l === 'the markets flagged Record could not be sent to the live module')).toHaveLength(1);
      expect(logs.some((l) => l.includes('secret'))).toBe(false);
    });

    it('stop being read again once the shutdown began', async () => {
      storeProbe.watchlistFailures = 1_000_000;
      start({ startupRetryDelayMs: () => 5 });
      init();
      await until(() => storeProbe.watchlistGets >= 3, 'some retries');
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      const gets = storeProbe.watchlistGets;
      await new Promise((r) => setTimeout(r, 60));
      expect(storeProbe.watchlistGets).toBe(gets);
      expect(fakeLive.recordedGiven).toEqual([]);
    });

    it('stop being read again after an init that failed once the module had started', async () => {
      storeProbe.watchlistFailures = 1_000_000;
      fakeLive.throwOnFeedListen = true;
      start({ startupRetryDelayMs: () => 5 });
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      await new Promise((r) => setTimeout(r, 10));
      const gets = storeProbe.watchlistGets;
      await new Promise((r) => setTimeout(r, 60));
      expect(storeProbe.watchlistGets).toBe(gets);
    });

    it('a live module that throws on them does not stop the core, and it says so', async () => {
      fakeLive.throwOnForward = true;
      start();
      init();
      await until(() => logs.includes('the markets flagged Record could not be sent to the live module'), 'the log line');
      expect(exit).not.toHaveBeenCalled();
    });
  });

  describe('the saved settings, at init', () => {
    it("are sent to the live module once, before any page connects", async () => {
      writeFileSync(path.join(tmp.dir, 'settings.json'), JSON.stringify({ version: 1, settings: { ...DEFAULT_SETTINGS, snapshotIntervalSec: 90 } }));
      start();
      expect(fakeLive.settingsGiven).toEqual([]); // not before init
      init();
      await until(() => fakeLive.settingsGiven.length >= 1, 'the start-up settings');
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.settingsGiven).toHaveLength(1);
      expect(storeProbe.settingsGets).toBe(1);
      expect((fakeLive.settingsGiven[0]!.settings as { snapshotIntervalSec: number }).snapshotIntervalSec).toBe(90);
    });

    it("come with the store's notice when the file was damaged", async () => {
      writeFileSync(path.join(tmp.dir, 'settings.json'), 'this is not json');
      start();
      init();
      await until(() => fakeLive.settingsGiven.length === 1, 'the start-up settings');
      expect(fakeLive.settingsGiven[0]!.settings).toEqual(DEFAULT_SETTINGS);
      expect(fakeLive.settingsGiven[0]!.notice).toBeDefined();
    });

    it('are read again after a read that failed, and sent once, with one fixed line in the log', async () => {
      storeProbe.settingsFailures = 2;
      start({ startupRetryDelayMs: () => 5 });
      init();
      await until(() => fakeLive.settingsGiven.length === 1, 'the settings after the retries');
      await new Promise((r) => setTimeout(r, 40));
      expect(fakeLive.settingsGiven).toHaveLength(1);
      expect(storeProbe.settingsGets).toBe(3);
      expect(logs.filter((l) => l === 'the settings could not be sent to the live module')).toHaveLength(1);
      expect(logs.some((l) => l.includes('secret'))).toBe(false);
    });

    it('stop being read again once the shutdown began', async () => {
      storeProbe.settingsFailures = 1_000_000;
      start({ startupRetryDelayMs: () => 5 });
      init();
      await until(() => storeProbe.settingsGets >= 3, 'some retries');
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      const gets = storeProbe.settingsGets;
      await new Promise((r) => setTimeout(r, 60));
      expect(storeProbe.settingsGets).toBe(gets);
      expect(fakeLive.settingsGiven).toEqual([]);
    });

    it('are not read when the live module did not start', async () => {
      fakeLive.failStart = true;
      start();
      init();
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.settingsGiven).toEqual([]);
      expect(storeProbe.settingsGets).toBe(0);
    });

    it('a live module that throws on them does not stop the core, and it says so', async () => {
      fakeLive.throwOnForward = true;
      start();
      init();
      await until(() => logs.includes('the settings could not be sent to the live module'), 'the log line');
      expect(exit).not.toHaveBeenCalled();
    });
  });

  describe('stopping the recorder', () => {
    it("stops the live module's recorder to its end before the storage begins to stop", async () => {
      fakeLive.stopRecorderImpl = async () => {
        order.push('recorder stop begins');
        await new Promise<void>((r) => setTimeout(r, 40));
        order.push('recorder stop ends');
      };
      storageStopImpl = async () => {
        await new Promise<void>((r) => setTimeout(r, 10));
      };
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(order).toEqual(['recorder stop begins', 'recorder stop ends', 'storage stop begins', 'storage stop ends']);
      expect(fakeLive.recorderStops).toBe(1);
    });

    it('asks the module once however often the shutdown is asked', async () => {
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'both answers');
      expect(fakeLive.recorderStops).toBe(1);
    });

    it("lets a test seam replace the module's stop", async () => {
      let seamStops = 0;
      startWithStorage({
        stopRecorder: async () => {
          seamStops += 1;
        },
      });
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(seamStops).toBe(1);
      expect(fakeLive.recorderStops).toBe(0);
    });

    it("still stops the storage when the module's recorder cannot stop, and says so", async () => {
      fakeLive.stopRecorderImpl = () => Promise.reject(new Error('recorder failed'));
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(order).toEqual(['storage stop begins', 'storage stop ends']);
      expect(logs).toContain('the recorder could not be stopped cleanly');
    });

    it('answers within the bound while the recorder never stops, and the storage is not stopped meanwhile', async () => {
      shutdownProbe.timeoutMs = 300;
      fakeLive.stopRecorderImpl = () => new Promise<void>(() => undefined);
      startWithStorage();
      init();
      const t0 = Date.now();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer', 3000);
      expect(Date.now() - t0).toBeLessThan(2500);
      expect(order).toEqual([]); // the storage waits for the recorder; the bound, not the recorder, ends the wait for the answer
    });

    it('does nothing for the recorder when init never came', async () => {
      startWithStorage();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLive.recorderStops).toBe(0);
    });
  });
});

describe('the shutdown', () => {
  it('flushes the work once however often it is asked, and answers each ask', async () => {
    start();
    init();
    const port = attach();
    port.send({ type: 'watchlist-create', id: 1, name: 'Games' });
    control.deliver({ type: 'shutdown' });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'both answers');
    expect(shutdownProbe.stops).toBe(1);
    control.deliver({ type: 'shutdown' }); // after it has finished: the same answer, no new work
    await until(() => control.count('shutdown-complete') === 3, 'the third answer');
    expect(shutdownProbe.stops).toBe(1);
    // the save that was under way finished before the answer
    expect(existsSync(path.join(tmp.dir, 'production', 'watchlists.json'))).toBe(true);
  });

  it('answers although init never came', async () => {
    start();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });

  it('closes the data channel: it answers nothing afterwards', async () => {
    start();
    init();
    const port = attach();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    port.send({ type: 'settings-load', id: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(port.posted).toEqual([]);
  });

  it('ignores a data port that arrives after the shutdown began', async () => {
    start();
    init();
    control.deliver({ type: 'shutdown' });
    const late = attach();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(late.started).toBe(false);
    expect(late.posted).toEqual([]);
    expect(late.closeCalls).toBe(1);
  });

  it('closes a late data port even when closing it throws', async () => {
    start();
    init();
    control.deliver({ type: 'shutdown' });
    const late = new FakePort();
    late.throwOnClose = true;
    control.deliver({ type: 'attach-data-port' }, [late]);
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(late.closeCalls).toBe(1);
  });

  it('ignores an init once the shutdown began, without a trace of a second init', async () => {
    start();
    control.deliver({ type: 'shutdown' });
    init();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs.some((l) => l.startsWith('init:'))).toBe(false);
    expect(logs).not.toContain('init ignored: already decided');
    expect(exit).not.toHaveBeenCalled();
  });

  it('stops the heartbeat', async () => {
    vi.useFakeTimers();
    start({ heartbeat: true });
    await vi.advanceTimersByTimeAsync(10_000);
    const before = control.count('diagnostic');
    expect(before).toBe(1);
    control.deliver({ type: 'shutdown' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(control.count('shutdown-complete')).toBe(1);
    expect(control.count('diagnostic')).toBe(before);
  });

  it('finishes all four flushes although stopping the probabilities store throws', async () => {
    probabilitiesProbe.throwOnStop = true;
    start();
    init();
    const port = attach();
    port.send({ type: 'watchlist-create', id: 2, name: 'Games' });
    port.send({ type: 'followed-set', id: 1, seriesTicker: 'KXSYNBUSY', follow: true });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(existsSync(path.join(tmp.dir, 'production', 'followed-series.json'))).toBe(true);
    expect(existsSync(path.join(tmp.dir, 'production', 'watchlists.json'))).toBe(true);
  });
});

describe('the parent watch', () => {
  const gone = () => Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });

  it('ends the core with exit(0) once its parent is gone, after a clean shutdown', async () => {
    let alive = true;
    start({
      parentProbe: () => {
        if (!alive) throw gone();
      },
      parentWatchMs: 10,
    });
    init();
    expect(exit).not.toHaveBeenCalled();
    alive = false;
    await until(() => exit.mock.calls.length > 0, 'the exit');
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(shutdownProbe.stops).toBe(1);
    expect(control.count('shutdown-complete')).toBe(0); // nobody is listening: it only ends
  });

  it('does not end the core for an error that is not "no such process"', async () => {
    start({
      parentProbe: () => {
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      },
      parentWatchMs: 5,
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(exit).not.toHaveBeenCalled();
  });

  it('ends within 2 seconds even when the shutdown never finishes', async () => {
    shutdownProbe.hang = true;
    vi.useFakeTimers();
    let alive = true;
    start({
      parentProbe: () => {
        if (!alive) throw gone();
      },
      parentWatchMs: 10,
    });
    alive = false;
    await vi.advanceTimersByTimeAsync(20); // the watch notices
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1900);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(110);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});

// The catalog side of the core (docs/market-data.md; KaDesk's decisions 16 and 18): the REST client and the catalog are stand-ins, and so are the live
// module and the storage. What is checked is when each starts, what each is given, what it is told, and how it stops.
describe('the catalog', () => {
  type StartOptions = Parameters<NonNullable<CoreDeps['startStorage']>>[0];
  const API = { sentinel: 'the store api' };
  const FAKE = { marker: 'the simulated REST fake' } as unknown as SyntheticKalshi;
  let storageStarts: StartOptions[];
  beforeEach(() => {
    storageStarts = [];
  });
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = (o) => {
    storageStarts.push(o);
    let stopping: Promise<void> | undefined;
    return {
      service: { api: API } as never,
      // Like the real handle: the work runs once, however often the stop is asked.
      stop: () =>
        (stopping ??= (async () => {
          fakeCatalog.calls.push('storage stop');
        })()),
    };
  };
  const startWithStorage = (over: Partial<CoreDeps> = {}): void => start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, ...over });
  const writerReady = (): void => storageStarts[0]!.onWriterReady!();
  /** Holds `simulatedRest` back until the test lets it go. */
  function holdSimulatedRest(): (fake: SyntheticKalshi | undefined) => void {
    let release!: (fake: SyntheticKalshi | undefined) => void;
    const held = new Promise<SyntheticKalshi | undefined>((resolve) => (release = resolve));
    fakeLive.simulatedRestImpl = () => held;
    return release;
  }
  const settle = (): Promise<void> => new Promise<void>((r) => setTimeout(r, 10));

  describe('starting', () => {
    it('a real run builds the REST client at once and starts the catalog with it and the store', () => {
      const environment = 'production' as const;
      startWithStorage();
      expect(fakeCatalog.restCalls).toEqual([]); // not before init
      init({ environment });
      expect(fakeCatalog.restCalls).toHaveLength(1);
      expect(fakeCatalog.restCalls[0]).toMatchObject({ environment, synthetic: false });
      expect('fake' in fakeCatalog.restCalls[0]!).toBe(false);
      expect(fakeCatalog.starts).toHaveLength(1);
      expect(fakeCatalog.starts[0]).toMatchObject({ environment });
      expect(fakeCatalog.starts[0]!.client).toBe(REST_CLIENT);
      expect(fakeCatalog.starts[0]!.storeApi).toBe(API);
      expect(typeof fakeCatalog.starts[0]!.log).toBe('function');
      expect(fakeCatalog.starts[0]!.recording).toBeUndefined(); // the live module has no list of the markets it records yet
    });

    it('a real run never waits for the simulated Kalshi', () => {
      startWithStorage();
      init();
      expect(fakeLive.simulatedRestCalls).toBe(0);
    });

    it('builds no REST client and starts no catalog when the storage did not start, and logs one fixed line', () => {
      start();
      init();
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
      expect(logs.filter((l) => l === 'the catalog does not start: the storage did not start')).toHaveLength(1);
    });

    it('starts no catalog when the storage could not be started', () => {
      startWithStorage({
        startStorage: () => {
          throw new Error('no storage');
        },
      });
      init();
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
    });

    it('starts nothing for a refused init', () => {
      startWithStorage();
      init({ environment: 'staging' });
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
    });

    it('starts nothing once a shutdown began, or for a second init', async () => {
      startWithStorage();
      init();
      init({ environment: 'production' });
      expect(fakeCatalog.starts).toHaveLength(1);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      init();
      expect(fakeCatalog.starts).toHaveLength(1);
    });

    it('starts nothing when the saved files could not be set up', () => {
      probabilitiesProbe.throwOnStart = true;
      startWithStorage();
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
    });

    it('a real run starts the catalog although the live module could not start', () => {
      fakeLive.failStart = true;
      startWithStorage();
      init();
      expect(exit).not.toHaveBeenCalled();
      expect(fakeCatalog.restCalls).toHaveLength(1);
      expect(fakeCatalog.starts).toHaveLength(1);
    });

    it('a simulated run starts no catalog when the live module could not start (it has no fake to give)', async () => {
      fakeLive.failStart = true;
      startWithStorage();
      init({ synthetic: true });
      await settle();
      expect(fakeCatalog.starts).toEqual([]);
      expect(fakeLive.simulatedRestCalls).toBe(0);
      expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
    });

    it('a simulated run whose live module throws at once when asked for the fake is taken as no fake', async () => {
      fakeLive.simulatedRestImpl = () => {
        throw new Error('side failed for KXSECRET-1');
      };
      startWithStorage();
      init({ synthetic: true });
      expect(exit).not.toHaveBeenCalled();
      await until(() => fakeCatalog.restCalls.length === 1, 'the REST attempt');
      expect(fakeCatalog.restCalls[0]!.fake).toBeUndefined();
      await settle();
      expect(fakeCatalog.starts).toEqual([]);
      expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
      expect(logs.join(' | ')).not.toContain('KXSECRET');
    });

    // The storage's handle is read for the live module first and for the catalog after it: a handle that fails the second read reaches the
    // catalog side's own backstop, in a real run (at once) and in a simulated one (after the wait).
    it.each([false, true])('goes on and logs one fixed phrase when the storage handle fails when the catalog side reads it (simulated: %s)', async (synthetic) => {
      fakeLive.simulatedRestImpl = async () => FAKE;
      let reads = 0;
      startWithStorage({
        startStorage: (o) => {
          const handle = fakeStorage(o);
          return {
            get service() {
              reads += 1;
              if (reads >= 2) throw new Error('handle failed for KXSECRET-1');
              return handle.service;
            },
            stop: handle.stop,
          };
        },
      });
      init({ synthetic });
      await until(() => logs.includes('the catalog could not be started'), 'the backstop phrase');
      expect(exit).not.toHaveBeenCalled();
      expect(fakeCatalog.starts).toEqual([]);
      expect(logs.join(' | ')).not.toContain('KXSECRET');
    });

    it('goes on without the catalog when the REST client cannot be built, and logs a fixed phrase', () => {
      fakeCatalog.throwOnRest = true;
      startWithStorage();
      init();
      expect(exit).not.toHaveBeenCalled();
      expect(fakeCatalog.starts).toEqual([]);
      expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
    });

    it('goes on without the catalog when it cannot start, and logs a fixed phrase', () => {
      fakeCatalog.throwOnStart = true;
      startWithStorage();
      init();
      expect(exit).not.toHaveBeenCalled();
      expect(logs).toContain('the catalog could not be started');
    });

    it('a simulated run waits for the live module\'s fake and hands it to the builder as it is', async () => {
      const release = holdSimulatedRest();
      startWithStorage();
      init({ synthetic: true });
      expect(fakeLive.simulatedRestCalls).toBe(1);
      await settle();
      expect(fakeCatalog.restCalls).toEqual([]); // still waiting
      expect(fakeCatalog.starts).toEqual([]);
      release(FAKE);
      await until(() => fakeCatalog.starts.length === 1, 'the catalog start');
      expect(fakeCatalog.restCalls).toHaveLength(1);
      expect(fakeCatalog.restCalls[0]!.synthetic).toBe(true);
      expect(fakeCatalog.restCalls[0]!.fake).toBe(FAKE);
      expect(fakeCatalog.starts[0]!.client).toBe(REST_CLIENT);
    });

    it('a simulated run whose live module has no fake starts no catalog and logs a fixed phrase, with no fall back to a real address', async () => {
      fakeLive.simulatedRestImpl = async () => undefined;
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeCatalog.restCalls.length === 1, 'the REST attempt');
      await settle();
      expect(fakeCatalog.restCalls[0]).toMatchObject({ synthetic: true, fake: undefined });
      expect(fakeCatalog.restCalls).toHaveLength(1); // no second try as a real run
      expect(fakeCatalog.starts).toEqual([]);
      expect(exit).not.toHaveBeenCalled();
      expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
    });

    it('a simulated run whose wait for the fake fails is taken as no fake', async () => {
      fakeLive.simulatedRestImpl = () => Promise.reject(new Error('side failed for KXSECRET-1'));
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeCatalog.restCalls.length === 1, 'the REST attempt');
      expect(fakeCatalog.restCalls[0]!.fake).toBeUndefined();
      await settle();
      expect(fakeCatalog.starts).toEqual([]);
    });

    it('a simulated run starts nothing when a shutdown began during the wait', async () => {
      const release = holdSimulatedRest();
      startWithStorage();
      init({ synthetic: true });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      release(FAKE);
      await settle();
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
    });

    it('a simulated run starts nothing when the init failed during the wait', async () => {
      const release = holdSimulatedRest();
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach(); // its channel is built again at init, with the hub, and that throws
      init({ synthetic: true });
      expect(exit).toHaveBeenCalledWith(1);
      release(FAKE);
      await settle();
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
    });
  });

  describe('the catalog\'s log', () => {
    it('reaches main as a diagnostic, and not the core\'s own log as well (one copy in a plain start)', () => {
      startWithStorage();
      init();
      fakeCatalog.starts[0]!.log('catalog: full sync, markets: 1 series, 2 events, 3 markets so far');
      expect(logs).not.toContain('catalog: full sync, markets: 1 series, 2 events, 3 markets so far');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'catalog: full sync, markets: 1 series, 2 events, 3 markets so far' });
    });

    it('puts the catalog prefix on a line that has none', () => {
      startWithStorage();
      init();
      fakeCatalog.starts[0]!.log('the sync failed');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'catalog: the sync failed' });
      expect(logs).not.toContain('catalog: the sync failed');
    });

    it('goes on to the core\'s log when main cannot be told', () => {
      startWithStorage();
      init();
      const post = control.postMessage.bind(control);
      control.postMessage = () => {
        throw new Error('channel closed');
      };
      try {
        expect(() => fakeCatalog.starts[0]!.log('catalog: idle')).not.toThrow();
      } finally {
        control.postMessage = post; // the shutdown at the end of the test answers through it
      }
      expect(logs).toContain('catalog: idle');
    });

    // The planted ticker: what the catalog logs goes out as it is, so the no-ticker checks below catch a catalog that logs one.
    it('carries a planted ticker to main, which the no-ticker checks would catch', () => {
      startWithStorage();
      init();
      fakeCatalog.starts[0]!.log('catalog: sync of KXSECRET-1 failed');
      expect(logs.join(' | ')).not.toContain('KXSECRET');
      expect(JSON.stringify(control.posted)).toContain('KXSECRET');
    });
  });

  describe('the REST client\'s warnings', () => {
    it('are counted and the count is logged once, in a fixed phrase, when the catalog stops', async () => {
      startWithStorage();
      init();
      const given = fakeCatalog.restCalls[0]!;
      expect(typeof given.onWarning).toBe('function');
      given.onWarning!('a market KXSECRET-1 had no price');
      given.onWarning!('a market KXSECRET-2 had no price');
      given.onWarning!('an event KXSECRET-3 had no title');
      expect(logs.join(' | ')).not.toContain('records in all'); // not before the stop
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs.filter((l) => l === 'catalog: the Kalshi client skipped or trimmed 3 records in all')).toHaveLength(1);
      expect(logs.join(' | ')).not.toContain('KXSECRET');
      expect(JSON.stringify(control.posted)).not.toContain('KXSECRET');
    });

    it('are said nothing of when there were none', async () => {
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs.join(' | ')).not.toContain('records in all');
    });

    it('are counted in a simulated run too', async () => {
      fakeLive.simulatedRestImpl = async () => FAKE;
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeCatalog.restCalls.length === 1, 'the REST attempt');
      expect(typeof fakeCatalog.restCalls[0]!.onWarning).toBe('function');
    });
  });

  describe('the live hub\'s reads', () => {
    it('reach the catalog at each call: none before it exists, its reads once it does, none after a shutdown began', async () => {
      const release = holdSimulatedRest();
      startWithStorage();
      init({ synthetic: true });
      const given = fakeLive.started[0]!;
      expect(typeof given.marketReads).toBe('function');
      expect(given.marketReads!()).toBeUndefined();
      release(FAKE);
      await until(() => fakeCatalog.starts.length === 1, 'the catalog start');
      expect(given.marketReads!()).toBe(MARKET_READS);
      control.deliver({ type: 'shutdown' });
      expect(given.marketReads!()).toBeUndefined();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('answer at once in a real run', () => {
      startWithStorage();
      init();
      expect(fakeLive.started[0]!.marketReads!()).toBe(MARKET_READS);
    });

    it('answer none when there is no catalog', () => {
      start();
      init();
      expect(fakeLive.started[0]!.marketReads!()).toBeUndefined();
    });
  });

  describe('the storage becoming ready', () => {
    it('is forwarded to the catalog at every ready after the catalog started', () => {
      startWithStorage();
      init();
      expect(fakeCatalog.calls).toEqual([]);
      writerReady();
      expect(fakeCatalog.calls).toEqual(['catalog storageReady']);
      writerReady(); // a restarted writer
      expect(fakeCatalog.calls).toEqual(['catalog storageReady', 'catalog storageReady']);
    });

    it('is forwarded once, as soon as the catalog exists, when the writer was ready before it started', () => {
      startWithStorage({
        startStorage: (o) => {
          const handle = fakeStorage(o);
          o.onWriterReady!();
          return handle;
        },
      });
      init();
      expect(fakeCatalog.starts).toHaveLength(1);
      expect(fakeCatalog.calls).toEqual(['catalog storageReady']);
    });

    it('is forwarded when a simulated run\'s catalog starts after the writer was up', async () => {
      const release = holdSimulatedRest();
      startWithStorage();
      init({ synthetic: true });
      writerReady(); // no catalog yet
      expect(fakeCatalog.calls).toEqual([]);
      release(FAKE);
      await until(() => fakeCatalog.calls.length === 1, 'the catalog being told');
      expect(fakeCatalog.calls).toEqual(['catalog storageReady']);
    });

    it('is not forwarded once the shutdown began', async () => {
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      writerReady();
      expect(fakeCatalog.calls).not.toContain('catalog storageReady');
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('is not forwarded after a failed init, although the catalog had started', async () => {
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeCatalog.starts).toHaveLength(1);
      writerReady();
      expect(fakeCatalog.calls).not.toContain('catalog storageReady');
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('survives a catalog that throws when told, at the writer and at the start, and logs a fixed phrase', () => {
      fakeCatalog.throwOnStorageReady = true;
      startWithStorage({
        startStorage: (o) => {
          const handle = fakeStorage(o);
          o.onWriterReady!();
          return handle;
        },
      });
      init();
      expect(exit).not.toHaveBeenCalled();
      // At the start, before any ready callback after it: the catalog's own call told it, and its failure is its own fixed phrase.
      expect(logs).toContain('the catalog could not be told the storage is ready');
      expect(logs).not.toContain('the catalog could not be started');
      expect(() => writerReady()).not.toThrow();
    });
  });

  describe('the data channel', () => {
    it('is given the catalog\'s services', async () => {
      startWithStorage();
      init();
      const port = attach();
      port.send({ type: 'categories', id: 1 });
      expect(await port.reply(1)).toMatchObject({ type: 'categories-result', categories: [{ category: 'Politics', count: 1 }] });
    });

    it('is given the catalog\'s status stream', async () => {
      startWithStorage();
      init();
      const port = attach();
      port.send({ type: 'status-subscribe', id: 5 });
      await until(() => fakeCatalog.statusSubscribes.includes(5), 'the status subscription');
    });

    it('gets the status stream and the services of a catalog that started after its channel was built, without a new channel', async () => {
      const release = holdSimulatedRest();
      startWithStorage();
      const port = attach(); // built before `init`, and again at `init` (with the hub)
      init({ synthetic: true });
      port.send({ type: 'status-subscribe', id: 1 });
      expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'the status is not available' }); // no catalog yet
      port.send({ type: 'categories', id: 2 });
      expect(await port.reply(2)).toMatchObject({ type: 'error', id: 2 });
      release(FAKE);
      await until(() => fakeCatalog.starts.length === 1, 'the catalog start');
      port.send({ type: 'status-subscribe', id: 3 });
      await until(() => fakeCatalog.statusSubscribes.includes(3), 'the status subscription');
      port.send({ type: 'categories', id: 4 });
      expect(await port.reply(4)).toMatchObject({ type: 'categories-result' });
    });

    it('has no status and no services when there is no catalog', async () => {
      start();
      init();
      const port = attach();
      port.send({ type: 'status-subscribe', id: 1 });
      expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'the status is not available' });
      port.send({ type: 'categories', id: 2 });
      expect(await port.reply(2)).toMatchObject({ type: 'error', id: 2 });
    });
  });

  describe('the shutdown', () => {
    it('stops the catalog\'s sync in the synchronous step, then the recorder, then the catalog, then the storage', async () => {
      const calls = fakeCatalog.calls;
      fakeCatalog.stopImpl = async () => {
        await new Promise<void>((r) => setTimeout(r, 20));
        calls.push('catalog stop ends');
      };
      startWithStorage({
        stopRecorder: async () => {
          calls.push('recorder stop begins');
          await new Promise<void>((r) => setTimeout(r, 20));
          calls.push('recorder stop ends');
        },
      });
      init();
      control.deliver({ type: 'shutdown' });
      // `stopSync` has run by the time the message handler returns: the synchronous step is the first thing the shutdown does.
      expect(calls[0]).toBe('catalog stopSync');
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(calls).toEqual(['catalog stopSync', 'recorder stop begins', 'recorder stop ends', 'catalog stop', 'catalog stop ends', 'storage stop']);
    });

    it('stops the catalog whether or not the owner\'s files were set up, once, however often it is asked', async () => {
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach(); // its channel is built again at init, with the hub, and that throws: no files, but the catalog had started
      init();
      expect(exit).toHaveBeenCalledWith(1);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeCatalog.calls).toEqual(['catalog stopSync', 'catalog stop', 'storage stop']);
    });

    it('a failed init stops the catalog it started at once, and the storage only after the catalog\'s stop', async () => {
      let finish!: () => void;
      fakeCatalog.stopImpl = () => new Promise<void>((r) => (finish = r));
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach();
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeCatalog.calls).toEqual(['catalog stopSync', 'catalog stop']); // at once, not left to a shutdown that may never come
      await settle();
      expect(fakeCatalog.calls).not.toContain('storage stop'); // still waiting for the catalog
      finish();
      await until(() => fakeCatalog.calls.includes('storage stop'), 'the storage stop');
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeCatalog.calls).toEqual(['catalog stopSync', 'catalog stop', 'storage stop']);
    });

    it('does not let a catalog stop that never ends hold up the answer past the shutdown\'s bound', async () => {
      shutdownProbe.timeoutMs = 300;
      fakeCatalog.stopImpl = () => new Promise<void>(() => undefined);
      startWithStorage();
      init();
      const t0 = Date.now();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer', 3000);
      expect(Date.now() - t0).toBeLessThan(3000);
    });

    it('closes the data channel and goes on although the catalog\'s synchronous stop throws, and logs a fixed phrase', async () => {
      fakeCatalog.throwOnStopSync = true;
      startWithStorage();
      init();
      const port = attach();
      port.send({ type: 'categories', id: 1 });
      expect(await port.reply(1)).toMatchObject({ type: 'categories-result' }); // open before the shutdown
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs).toContain('the catalog could not be stopped cleanly');
      expect(fakeCatalog.calls).toContain('storage stop');
      // The channel was closed in the same synchronous step: a request after the shutdown gets no reply.
      const asked = port.posted.length;
      port.send({ type: 'categories', id: 2 });
      await settle();
      expect(port.posted.length).toBe(asked);
    });

    it('stops the storage although the catalog\'s timed stop rejects, and logs a fixed phrase', async () => {
      fakeCatalog.stopImpl = () => Promise.reject(new Error('stop failed for KXSECRET-1'));
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeCatalog.calls).toContain('storage stop');
      expect(logs).toContain('the catalog could not be stopped cleanly');
      expect(logs.join(' | ')).not.toContain('KXSECRET');
    });

    it('stops nothing of the catalog when none started', async () => {
      start();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeCatalog.calls).toEqual([]);
    });
  });

  it.each(['throwOnRest', 'throwOnStart', 'throwOnStorageReady', 'throwOnStopSync'] as const)('logs no ticker when the stand-ins fail (%s)', async (flag) => {
    fakeCatalog[flag] = true;
    fakeCatalog.stopImpl = () => Promise.reject(new Error('stop failed for KXSECRET-1'));
    startWithStorage({
      startStorage: (o) => {
        const handle = fakeStorage(o);
        o.onWriterReady!();
        return handle;
      },
    });
    init();
    writerReady();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs.join(' | ')).not.toContain('KXSECRET');
    expect(JSON.stringify(control.posted)).not.toContain('KXSECRET'); // what main was told, too
  });
});

// The core keeps the kill switch's latch (docs/stopping.md, "The kill switch and the latch"): `init` gives the first state and the `latch`
// message changes it. Nothing reads it yet (the gateway is step 9); the test seam `onLatchState` hands the state over.
describe('the latch', () => {
  let latch: import('./gateway/latch-state').LatchView | undefined;
  const startLatch = (): void => {
    latch = undefined;
    start({ onLatchState: (s) => (latch = s) });
  };

  it.each([true, false])('keeps init\'s latched value (%s)', (value) => {
    startLatch();
    expect(latch).toBeUndefined(); // nothing is handed on before a good init
    init({ latched: value });
    expect(latch?.isLatched()).toBe(value);
  });

  /** The latch lines main was sent (the core's own log isn't shown in main's terminal). */
  const latchLines = (): string[] => control.posted.flatMap((m) => (m.type === 'diagnostic' && m.detail.startsWith('latch') ? [m.detail] : []));

  it.each([
    [true, 'latch at start: latched'],
    [false, 'latch at start: not latched'],
  ])('tells main the latch init gave (%s)', (value, line) => {
    startLatch();
    init({ latched: value });
    expect(latchLines()).toEqual([line]);
  });

  it('tells main each latch it applies, and each refused value', () => {
    startLatch();
    init({ latched: false });
    control.deliver({ type: 'latch', latched: true });
    control.deliver({ type: 'latch', latched: true });
    control.deliver({ type: 'latch', latched: false });
    control.deliver({ type: 'latch', latched: 'no' });
    expect(latchLines()).toEqual([
      'latch at start: not latched',
      'latch: latched',
      'latch: latched',
      'latch: not latched',
      'latch refused: the value is not a boolean, so the core is latched',
    ]);
  });

  it('changes with a latch message, both ways, and logs fixed phrases', () => {
    startLatch();
    init({ latched: false });
    control.deliver({ type: 'latch', latched: true });
    expect(latch?.isLatched()).toBe(true);
    control.deliver({ type: 'latch', latched: false });
    expect(latch?.isLatched()).toBe(false);
    expect(latchLines()).toContain('latch: latched');
    expect(latchLines()).toContain('latch: not latched');
  });

  it('tells a listener on the state when the message changes it', () => {
    startLatch();
    init({ latched: false });
    const seen: boolean[] = [];
    latch!.onChange((v) => seen.push(v));
    control.deliver({ type: 'latch', latched: true });
    control.deliver({ type: 'latch', latched: true });
    expect(seen).toEqual([true]);
  });

  it.each([
    ['text', 'false'],
    ['a number', 0],
    ['null', null],
    ['missing', undefined],
    ['an object', { a: 1 }],
  ])('latches on a latch message whose value is %s, from an unlatched state', (_name, bad) => {
    startLatch();
    init({ latched: false });
    control.deliver({ type: 'latch', latched: bad });
    expect(latch?.isLatched()).toBe(true);
    expect(latchLines()).toContain('latch refused: the value is not a boolean, so the core is latched');
  });

  it('stays latched on a bad latch message, and on a good false only after', () => {
    startLatch();
    init({ latched: true });
    control.deliver({ type: 'latch', latched: 'false' });
    expect(latch?.isLatched()).toBe(true);
    control.deliver({ type: 'latch', latched: false });
    expect(latch?.isLatched()).toBe(false);
  });

  it('ignores a latch message before init, and does not change what init then gives', () => {
    startLatch();
    control.deliver({ type: 'latch', latched: true });
    expect(logs.some((l) => l.startsWith('latch') || l.startsWith('a control message failed'))).toBe(false);
    expect(latchLines()).toEqual([]);
    init({ latched: false });
    expect(latch?.isLatched()).toBe(false);
  });

  it('ignores a latch message after a refused init', () => {
    startLatch();
    init({ latched: 'yes' });
    control.deliver({ type: 'latch', latched: false });
    expect(latch).toBeUndefined();
    expect(latchLines()).toEqual([]);
    expect(logs.some((l) => l.startsWith('latch') || l.startsWith('a control message failed'))).toBe(false);
  });

  it('hands over a read-only view, which has no set (only the core\'s control module changes the state)', () => {
    startLatch();
    init({ latched: false });
    expect(latch).toBeDefined();
    expect('set' in latch!).toBe(false);
    expect(typeof (latch as { set?: unknown }).set).toBe('undefined');
    control.deliver({ type: 'latch', latched: true });
    expect(latch?.isLatched()).toBe(true); // the view still follows the state
  });

  // Latching is the safe direction (docs/stopping.md): an order could still be in flight while the core stops, so a true applies after a shutdown
  // began. Only a false, the way out of "latched", keeps the guards.
  it('still latches on a latch: true after a shutdown began, and logs it', async () => {
    startLatch();
    init({ latched: false });
    control.deliver({ type: 'shutdown' });
    control.deliver({ type: 'latch', latched: true });
    expect(latch?.isLatched()).toBe(true);
    expect(latchLines()).toContain('latch: latched');
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });

  it('latches on a value that is not a boolean after a shutdown began', async () => {
    startLatch();
    init({ latched: false });
    control.deliver({ type: 'shutdown' });
    control.deliver({ type: 'latch', latched: 'false' });
    expect(latch?.isLatched()).toBe(true);
    expect(latchLines()).toContain('latch refused: the value is not a boolean, so the core is latched');
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });

  it('ignores a latch: false after a shutdown began, and stays latched', async () => {
    startLatch();
    init({ latched: true });
    control.deliver({ type: 'shutdown' });
    control.deliver({ type: 'latch', latched: false });
    expect(latch?.isLatched()).toBe(true);
    expect(latchLines()).not.toContain('latch: not latched');
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });

  it('is not changed by a second init', () => {
    startLatch();
    init({ latched: false });
    const first = latch;
    init({ latched: true });
    expect(latch).toBe(first);
    expect(latch?.isLatched()).toBe(false);
  });

  it('logs only fixed phrases for the latch, never the value it was given', () => {
    startLatch();
    init({ latched: false });
    for (const v of [true, false, 'SECRET-TEXT', { k: 'SECRET-TEXT' }, null]) control.deliver({ type: 'latch', latched: v });
    const lines = latchLines();
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(['latch at start: latched', 'latch at start: not latched', 'latch: latched', 'latch: not latched', 'latch refused: the value is not a boolean, so the core is latched']).toContain(l);
    }
    expect(logs.join(' | ')).not.toContain('SECRET-TEXT');
    expect(JSON.stringify(control.posted)).not.toContain('SECRET-TEXT');
  });

  it('keeps the core going when the hand-over throws', () => {
    start({
      onLatchState: () => {
        throw new Error('boom');
      },
    });
    init();
    expect(exit).not.toHaveBeenCalled();
    expect(logs).toContain('init: production');
  });
});

// The keys for orders and the order client (KaDesk's decision 21, step 4). The order client's builder and its
// write queue are stand-ins (`kalshi/orders.ts` and the others have their own tests); the account keys are the real ones.
describe('the order side', () => {
  const READ_ID = 'a1b2c3d4-0000-4000-8000-readkeyid-0001';
  const TRADING_ID = 'a1b2c3d4-0000-4000-8000-tradingkeyid-002';
  const pem = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const READ = { keyId: READ_ID, pem: pem() };
  const TRADING = { keyId: TRADING_ID, pem: pem() };
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });
  // The order client is built beside the catalog's REST client, which needs the storage.
  const startWithStorage = (over: Partial<CoreDeps> = {}): void => start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, ...over });
  const SIM = { environment: 'production', fetch: vi.fn(async () => ({ sentinel: 'the simulated answer' })) } as unknown as SyntheticKalshi;
  const lines = (prefix: string): string[] => control.posted.flatMap((m) => (m.type === 'diagnostic' && m.detail.startsWith(prefix) ? [m.detail] : []));
  const client = () => fakeOrders.clients[0]!;

  describe('the keys', () => {
    it('gives the account keys both keys of the message, after a good init', () => {
      startWithStorage();
      init();
      expect(client().tradingKey()).toBeUndefined();
      expect(client().readKey()).toBeUndefined();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(client().readKey()?.keyId).toBe(READ_ID);
      expect(client().tradingKey()?.keyId).toBe(TRADING_ID);
      expect(fakeLive.readKeys[0]).toBe(READ); // the live feed still gets the read field as it was sent
      expect(lines('keys:')).toEqual([]);
    });

    it("gives the order client's account the message's subaccount: 0 when none, none when it is invalid, with the keys kept (step 12b, KaDesk's decision 59)", () => {
      startWithStorage();
      init();
      expect(client().account()).toBeUndefined(); // before the first message
      control.deliver({ type: 'keys', read: READ, trading: TRADING, subaccount: 7 });
      expect(client().account()).toBe(7);
      expect(client().tradingKey()?.keyId).toBe(TRADING_ID);
      control.deliver({ type: 'keys', read: READ, trading: TRADING }); // none named: the primary
      expect(client().account()).toBe(0);
      control.deliver({ type: 'keys', read: READ, trading: TRADING, subaccount: 64 });
      expect(client().account()).toBeUndefined();
      expect(client().tradingKey()?.keyId).toBe(TRADING_ID); // the trading key is kept: the core's own cancels still need it
      expect(client().readKey()?.keyId).toBe(READ_ID); // the read key is kept
      expect(lines('keys:')).toEqual(['keys: the subaccount from main is not a number from 1 to 63; no order or order group is made until main sends a good one']);
    });

    it('replaces both keys at each message, and null clears one', () => {
      startWithStorage();
      init();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      control.deliver({ type: 'keys', read: null, trading: TRADING });
      expect(client().readKey()).toBeUndefined();
      expect(client().tradingKey()?.keyId).toBe(TRADING_ID);
      control.deliver({ type: 'keys', read: READ });
      expect(client().readKey()?.keyId).toBe(READ_ID);
      expect(client().tradingKey()).toBeUndefined();
    });

    it('takes a production trading key, and keeps the read key', () => {
      startWithStorage();
      init({ environment: 'production' });
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(client().readKey()?.keyId).toBe(READ_ID);
      expect(client().tradingKey()?.keyId).toBe(TRADING_ID);
      expect(lines('keys:')).toEqual([]);
    });

    it('drops a key that cannot be loaded with a fixed line, and keeps the other', () => {
      startWithStorage();
      init();
      control.deliver({ type: 'keys', read: READ, trading: { keyId: TRADING_ID, pem: 'ZZSECRETPEMBODY' } });
      expect(client().readKey()?.keyId).toBe(READ_ID);
      expect(client().tradingKey()).toBeUndefined();
      expect(lines('keys:')).toEqual(['keys: the trading key from main cannot be loaded; orders have no trading key']);
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });

    it('ignores keys before init, and once the shutdown began', async () => {
      startWithStorage();
      control.deliver({ type: 'keys', read: READ, trading: TRADING }); // before init: nothing exists to hold it
      init();
      expect(client().tradingKey()).toBeUndefined();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(client().tradingKey()).toBeUndefined();
      expect(client().readKey()).toBeUndefined();
    });

    // A refused init makes no key holder, and a failed one makes it before the files that failed: the `files` guard is what keeps both from taking keys. A key that
    // cannot be loaded would be logged by a holder that took it, so the absence of the line is what shows the message was ignored.
    it.each([
      ['a refused init', () => init({ environment: 'staging' })],
      ['a failed init', () => {
        probabilitiesProbe.failSetup = true;
        init();
      }],
    ])('ignores keys after %s', (_name, doInit) => {
      start();
      doInit();
      expect(exit).toHaveBeenCalledWith(1);
      control.deliver({ type: 'keys', read: READ, trading: { keyId: TRADING_ID, pem: 'ZZSECRETPEMBODY' } });
      expect(lines('keys:')).toEqual([]);
      expect(fakeLive.readKeys).toEqual([]);
      expect(fakeOrders.clients).toEqual([]);
    });

    it('gives the account keys the keys even when the live module throws on them, and logs only the fixed line', () => {
      fakeLive.throwOnSetReadKey = true;
      startWithStorage();
      init();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(logs).toContain('a control message failed: keys');
      expect(client().tradingKey()?.keyId).toBe(TRADING_ID);
    });

    it('keeps both keys out of every log line and every message to main', async () => {
      startWithStorage();
      init();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      control.deliver({ type: 'keys', read: { keyId: READ_ID, pem: 42 }, trading: { keyId: 'bad id', pem: TRADING.pem } });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      const all = JSON.stringify([logs, control.posted]);
      for (const secret of ['PRIVATE KEY', READ_ID, TRADING_ID, 'bad id']) expect(all).not.toContain(secret);
    });
  });

  describe('the order client', () => {
    it('is built once after init, with the account keys, its own write queue and its own read bucket', async () => {
      const environment = 'production' as const;
      startWithStorage();
      expect(fakeOrders.clients).toEqual([]); // not before init
      init({ environment });
      expect(fakeOrders.clients).toHaveLength(1);
      const o = client();
      expect(o).toMatchObject({ environment, synthetic: false, baseUrl: KALSHI_BASE_URLS[environment] });
      expect(typeof o.fetch).toBe('function');
      // Its own bucket of 50 tokens a second (the catalog's 100 and these stay within Kalshi's Basic 200), never the catalog's.
      expect(o.readLimiter).toBeInstanceOf(TokenBucket);
      expect(o.readLimiter).not.toBe(REST_LIMITER);
      await expect(o.readLimiter.acquire(51)).rejects.toThrow(RangeError);
      await expect(o.readLimiter.acquire(50)).resolves.toBeUndefined();
      expect(fakeOrders.writers).toHaveLength(1);
      expect(o.writer).toBe(fakeOrders.writers[0]);
      expect(fakeOrders.writerOptions).toEqual([{ tokensPerSecond: 100 }]);
      expect(fakeCatalog.starts).toHaveLength(1);
    });

    it('sends its lines to main, with the orders prefix', () => {
      startWithStorage();
      init();
      client().log('the order client says something');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'orders: the order client says something' });
    });

    it('is built with no storage, though the catalog and its REST client are not', () => {
      start();
      init();
      expect(fakeOrders.clients).toHaveLength(1);
      expect(fakeOrders.writers).toHaveLength(1);
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
    });

    it('is built when the catalog\'s REST client cannot be built, with a bucket of its own', () => {
      fakeCatalog.throwOnRest = true;
      startWithStorage();
      init();
      expect(fakeOrders.clients).toHaveLength(1);
      expect(client().readLimiter).toBeInstanceOf(TokenBucket);
      expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
      expect(logs).not.toContain('the order client could not be set up');
    });

    it('a failure to build it is logged as one fixed phrase, stops the writer, and never stops the core or the catalog', () => {
      fakeOrders.throwOnClient = true;
      startWithStorage();
      init();
      expect(exit).not.toHaveBeenCalled();
      expect(logs.filter((l) => l === 'the order client could not be set up')).toHaveLength(1);
      expect(logs.join(' | ')).not.toContain('KXSECRET');
      expect(fakeOrders.writers[0]!.stopped).toBe(1);
      expect(fakeCatalog.starts).toHaveLength(1);
    });

    it('a failed init builds no order client or write queue, and the shutdown that follows has none to stop', async () => {
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeOrders.clients).toEqual([]);
      expect(fakeOrders.writers).toEqual([]);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeOrders.writers).toEqual([]);
    });

    it('stops the write queue once at the shutdown', async () => {
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(fakeOrders.writers[0]!.stopped).toBe(1);
    });

    it('a write queue that throws on stop does not stop the shutdown, and is logged as a fixed phrase', async () => {
      startWithStorage();
      init();
      fakeOrders.writers[0]!.throwOnStop = true;
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs).toContain('the order writer could not be stopped cleanly');
    });

    it('in a simulated run, is built when the simulated Kalshi arrives, over its address and its fetch', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      expect(fakeLive.simulatedRestCalls).toBe(1); // the catalog side and the order client share the one ask
      expect(client()).toMatchObject({ environment: 'production', synthetic: true, baseUrl: SYNTHETIC_BASE_URL });
      await client().fetch('http://127.0.0.1:9/trade-api/v2/x', { method: 'GET', headers: {}, redirect: 'error' });
      expect(SIM.fetch).toHaveBeenCalled();
    });

    it('in a simulated run, a shutdown before the simulated Kalshi arrives builds no order client', async () => {
      let release: (fake: SyntheticKalshi) => void = () => undefined;
      fakeLive.simulatedRestImpl = () => new Promise<SyntheticKalshi>((resolve) => (release = resolve));
      startWithStorage();
      init({ synthetic: true });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      release(SIM);
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(fakeOrders.clients).toEqual([]);
      expect(fakeOrders.writers).toEqual([]);
    });

    it('in a simulated run with no usable simulated Kalshi, is not built, with the fixed phrase, and the catalog is not affected', async () => {
      fakeLive.simulatedRestImpl = async () => ({ environment: 'production' }) as unknown as SyntheticKalshi; // no fetch
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeCatalog.starts.length === 1, 'the catalog');
      expect(fakeOrders.clients).toEqual([]);
      expect(logs).toContain('the order client could not be set up');
    });
  });

  // The order group's keeper (step 8b-i; KaDesk's decisions 30 to 32): built once after the order client, fed by the private feed, main's `order-group-saved` and the keys.
  describe("the order group's keeper", () => {
    const keeperOptions = () => fakeKeeper.builds[0]!;
    const groupPosts = (): CoreToMain[] => control.posted.filter((m) => m.type === 'order-group' || m.type === 'order-group-tripped');
    const emit = (e: unknown): void => {
      for (const l of fakeLive.privateListeners) void l(e as PrivateEvent);
    };
    const UPDATE = { eventType: 'triggered', orderGroupId: 'G'.repeat(8) };
    const GROUP_EVENT = { kind: 'group', update: UPDATE };

    it("is built once after init, with the order client, the latch's view and init's groups as received", () => {
      startWithStorage();
      expect(fakeKeeper.builds).toEqual([]); // not before init
      init({ groups: ['g-old', 'g-new'] });
      expect(fakeKeeper.builds).toHaveLength(1);
      const o = keeperOptions();
      expect(o.orders).toBe(ORDER_CLIENT);
      expect(o.held).toEqual(['g-old', 'g-new']);
      expect(o.latch.isLatched()).toBe(false);
      expect(Object.keys(o.latch).sort()).toEqual(['isLatched', 'onChange']); // read-only
    });

    it('is built right after the order client', () => {
      const order: string[] = [];
      startWithStorage({
        createOrderClient: (o) => {
          order.push('client');
          return fakeOrders.createClient(o);
        },
        createGroupKeepers: (o) => {
          order.push('keeper');
          return fakeKeeper.create(o);
        },
      });
      init();
      expect(order).toEqual(['client', 'keeper']);
    });

    it('is given no groups when init has none', () => {
      startWithStorage();
      init();
      expect(keeperOptions().held).toBeUndefined();
      expect(keeperOptions().heldIndexes).toBeUndefined();
    });

    it("is given init's group indexes as received, and no indexes list unless the deps name one", () => {
      startWithStorage();
      init({ groups: ['g-a', 'g-b'], groupIndexes: { 'g-a': 0, 'g-b': 3 } } as never);
      expect(keeperOptions().heldIndexes).toEqual({ 'g-a': 0, 'g-b': 3 });
      expect(keeperOptions().indexes).toBeUndefined();
    });

    it('is given a group-indexes value that is not a map as received, and the indexes the deps name', () => {
      startWithStorage({ orderGroupIndexes: [0, 5] });
      init({ groups: ['g-a'], groupIndexes: 'not a map' } as never);
      expect(keeperOptions().heldIndexes).toBe('not a map');
      expect(keeperOptions().indexes).toEqual([0, 5]);
    });

    it('is given a groups value that is not a list as received', () => {
      startWithStorage();
      init({ groups: 'not a list' });
      expect(keeperOptions().held).toBe('not a list');
    });

    it("follows the core's latch: the view shows a latched start and each latch message", () => {
      startWithStorage();
      init({ latched: true });
      const view = keeperOptions().latch;
      const seen: boolean[] = [];
      view.onChange((l) => seen.push(l));
      expect(view.isLatched()).toBe(true);
      control.deliver({ type: 'latch', latched: false });
      expect(view.isLatched()).toBe(false);
      control.deliver({ type: 'latch', latched: true });
      expect(view.isLatched()).toBe(true);
      expect(seen).toEqual([false, true]);
    });

    it('reports a new group to main, with `replaces` (a list) only when it replaces some', () => {
      startWithStorage();
      init();
      keeperOptions().report('G1', 0);
      keeperOptions().report('G2', 0, ['G1']);
      keeperOptions().report('G3', 0, ['G1', 'G2']);
      expect(groupPosts()).toEqual([
        { type: 'order-group', id: 'G1', exchangeIndex: 0 },
        { type: 'order-group', id: 'G2', exchangeIndex: 0, replaces: ['G1'] },
        { type: 'order-group', id: 'G3', exchangeIndex: 0, replaces: ['G1', 'G2'] },
      ]);
      expect(Object.keys(groupPosts()[0]!)).toEqual(['type', 'id', 'exchangeIndex']); // no `replaces: undefined`
    });

    it('reports each new group with the exchange index the keepers named', () => {
      startWithStorage();
      init();
      keeperOptions().report('G2a', 2);
      keeperOptions().report('G3a', 3, ['G3old']);
      expect(groupPosts()).toEqual([
        { type: 'order-group', id: 'G2a', exchangeIndex: 2 },
        { type: 'order-group', id: 'G3a', exchangeIndex: 3, replaces: ['G3old'] },
      ]);
    });

    it('reports a new group without `replaces` when the list is empty', () => {
      startWithStorage();
      init();
      keeperOptions().report('G1', 0, []);
      expect(groupPosts()).toEqual([{ type: 'order-group', id: 'G1', exchangeIndex: 0 }]);
      expect(Object.keys(groupPosts()[0]!)).toEqual(['type', 'id', 'exchangeIndex']);
    });

    it('tells main of a trip', () => {
      startWithStorage();
      init();
      keeperOptions().tripped('live');
      keeperOptions().tripped('live');
      expect(groupPosts()).toEqual([{ type: 'order-group-tripped' }, { type: 'order-group-tripped' }]);
    });

    it('sends the keeper\'s lines to main as diagnostics, as they are', () => {
      startWithStorage();
      init();
      keeperOptions().log('order group: a group is made (a limit of 3 contracts); main is to save it');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'order group: a group is made (a limit of 3 contracts); main is to save it' });
    });

    it('is built in a real run with no storage, as the order client is', () => {
      start();
      init();
      expect(fakeOrders.clients).toHaveLength(1);
      expect(fakeKeeper.builds).toHaveLength(1);
    });

    it.each([
      ['a refused init', () => init({ environment: 'staging', groups: ['g'] })],
      ['a failed init', () => {
        probabilitiesProbe.failSetup = true;
        init({ groups: ['g'] });
      }],
    ])('is not built after %s', async (_name, doInit) => {
      startWithStorage();
      doInit();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeKeeper.builds).toEqual([]);
      control.deliver({ type: 'order-group-saved', id: 'g' });
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeKeeper.calls).toEqual([]);
    });

    it('is not built when the order client is not', () => {
      fakeOrders.throwOnClient = true;
      startWithStorage();
      init({ groups: ['g'] });
      expect(fakeOrders.clients).toEqual([]);
      expect(fakeKeeper.builds).toEqual([]);
      expect(logs).toContain('the order client could not be set up');
    });

    it('is not built in a simulated run with no usable simulated Kalshi (no order client)', async () => {
      fakeLive.simulatedRestImpl = async () => ({ environment: 'production' }) as unknown as SyntheticKalshi; // no fetch
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeCatalog.starts.length === 1, 'the catalog');
      expect(fakeKeeper.builds).toEqual([]);
    });

    it('in a simulated run, is built when the simulated Kalshi arrives, and not if a shutdown came first', async () => {
      let release: (fake: SyntheticKalshi) => void = () => undefined;
      fakeLive.simulatedRestImpl = () => new Promise<SyntheticKalshi>((resolve) => (release = resolve));
      startWithStorage();
      init({ synthetic: true });
      expect(fakeKeeper.builds).toEqual([]);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      release(SIM);
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(fakeKeeper.builds).toEqual([]);
      expect(fakeKeeper.calls).toEqual([]);
    });

    it('in a simulated run, is built once the simulated Kalshi arrives', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeKeeper.builds.length === 1, 'the keeper');
      expect(fakeKeeper.builds[0]!.orders).toBe(ORDER_CLIENT);
    });

    it('a failure to build it is one fixed line to main, and the core goes on without it', async () => {
      fakeKeeper.throwOnBuild = true;
      startWithStorage();
      init();
      expect(exit).not.toHaveBeenCalled();
      expect(lines('order group:')).toEqual(['order group: the keeper could not be started']);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      expect(fakeOrders.clients).toHaveLength(1); // the order client is kept
      expect(fakeCatalog.starts).toHaveLength(1);
      control.deliver({ type: 'order-group-saved', id: 'g' });
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(fakeKeeper.calls).toEqual([]);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it("gives it the private feed's group updates, as the same object, with no ledger", () => {
      startWithStorage(); // no ledger here
      init();
      expect(fakeLive.privateListeners).toHaveLength(2); // the keeper's, then the gateway's fill-time listener
      emit(GROUP_EVENT);
      expect(fakeKeeper.updates).toEqual([UPDATE]);
      expect(fakeKeeper.updates[0]).toBe(UPDATE);
    });

    it('gives it the group updates with a ledger too, which gets no group event', () => {
      const records: unknown[] = [];
      const ledger = { begin: () => undefined, record: (r: unknown) => records.push(r), stop: async () => undefined } as unknown as LedgerServiceLike;
      startWithStorage({ startLedger: () => ledger });
      init();
      expect(fakeLive.privateListeners).toHaveLength(3); // the ledger's, the keeper's, the gateway's fill-time listener
      emit(GROUP_EVENT);
      expect(fakeKeeper.updates).toEqual([UPDATE]);
      expect(records).toEqual([]);
    });

    it('gives it no event that is not a group update', () => {
      startWithStorage();
      init();
      for (const e of [
        { kind: 'fill', fill: {}, raw: '{}' },
        { kind: 'order', order: {} },
        { kind: 'stream-start', channel: 'user_orders' },
        { kind: 'missed', channel: undefined },
      ]) {
        emit(e);
      }
      expect(fakeKeeper.updates).toEqual([]);
    });

    it('drops a group update that comes before the keeper is built (a simulated run waits for the fake), and gives later ones', async () => {
      let release: (fake: SyntheticKalshi) => void = () => undefined;
      fakeLive.simulatedRestImpl = () => new Promise<SyntheticKalshi>((resolve) => (release = resolve));
      startWithStorage();
      init({ synthetic: true });
      emit(GROUP_EVENT);
      expect(fakeKeeper.updates).toEqual([]);
      release(SIM);
      await until(() => fakeKeeper.builds.length === 1, 'the keeper');
      emit(GROUP_EVENT);
      expect(fakeKeeper.updates).toEqual([UPDATE]);
    });

    it('a keeper that throws on an update does not break the next one or the core', () => {
      startWithStorage();
      init();
      fakeKeeper.throwOnUpdateOnce = true;
      expect(() => emit(GROUP_EVENT)).not.toThrow();
      emit(GROUP_EVENT);
      expect(fakeKeeper.calls).toEqual(['onUpdate', 'onUpdate']);
      expect(fakeKeeper.updates).toEqual([UPDATE]);
      expect(exit).not.toHaveBeenCalled();
    });

    it('a private feed that will not take the keeper\'s listener is one fixed line to main, and the core goes on', () => {
      fakeLive.throwOnPrivateListen = true;
      startWithStorage();
      init();
      expect(lines('order group:')).toEqual(['order group: could not listen to the private feed']);
      expect(exit).not.toHaveBeenCalled();
      expect(fakeKeeper.builds).toHaveLength(1);
    });

    it("gives it main's `order-group-saved` after a good init", () => {
      startWithStorage();
      init();
      control.deliver({ type: 'order-group-saved', id: 'G1' });
      expect(fakeKeeper.saved).toEqual(['G1']);
    });

    it('ignores `order-group-saved` before init and once the shutdown began', async () => {
      startWithStorage();
      control.deliver({ type: 'order-group-saved', id: 'G0' }); // before init
      init();
      expect(fakeKeeper.saved).toEqual([]);
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'order-group-saved', id: 'G1' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeKeeper.saved).toEqual([]);
    });

    it('tells it the keys changed at each keys message, after the order client has them', () => {
      startWithStorage();
      init();
      let seenTrading: string | undefined;
      fakeKeeper.onCall = () => (seenTrading = client().tradingKey()?.keyId);
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(fakeKeeper.calls).toEqual(['keysChanged']);
      expect(seenTrading).toBe(TRADING_ID);
      control.deliver({ type: 'keys', read: null, trading: null });
      expect(fakeKeeper.calls).toEqual(['keysChanged', 'keysChanged']);
    });

    it('tells it the keys changed even when the live module throws on the keys', () => {
      fakeLive.throwOnSetReadKey = true;
      startWithStorage();
      init();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(logs).toContain('a control message failed: keys');
      expect(fakeKeeper.calls).toEqual(['keysChanged']);
    });

    it('a keeper whose keysChanged throws harms nothing: the keys message does not fail, and the next one is delivered', () => {
      fakeKeeper.throwOnKeysChanged = true;
      startWithStorage();
      init();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(fakeKeeper.calls).toEqual(['keysChanged']);
      expect(logs).not.toContain('a control message failed: keys');
      expect(logs.join('\n')).not.toContain('KXSECRET-1');
      control.deliver({ type: 'keys', read: null, trading: null });
      expect(fakeKeeper.calls).toEqual(['keysChanged', 'keysChanged']);
    });

    it('is told of no keys before init, or once the shutdown began', async () => {
      startWithStorage();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeKeeper.calls).not.toContain('keysChanged');
    });

    it('is stopped once at the shutdown, ahead of the order writer', async () => {
      const order: string[] = [];
      startWithStorage();
      init();
      const realStop = fakeOrders.writers[0]!.stop;
      fakeOrders.writers[0]!.stop = () => {
        order.push('writer stop');
        realStop();
      };
      fakeKeeper.onCall = (c) => order.push(`keeper ${c}`);
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(order).toEqual(['keeper stop', 'writer stop']);
      expect(fakeKeeper.calls).toEqual(['stop']);
    });

    it('a keeper that throws on stop does not stop the shutdown, and is logged as a fixed phrase', async () => {
      fakeKeeper.throwOnStop = true;
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs).toContain('the order group keeper could not be stopped cleanly');
      expect(logs.join(' | ')).not.toContain('KXSECRET');
      expect(fakeOrders.writers[0]!.stopped).toBe(1); // the writer is still stopped
    });

    it('is not built when init fails late (the hub listener throws), and a shutdown has nothing to stop', async () => {
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeKeeper.builds).toEqual([]);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeKeeper.calls).toEqual([]);
    });
  });

  // The re-arm's check that none of improvedbroccoli's orders rests (step 8b-ii, KaDesk's decision 33): main's `rest-check`, answered with `rest-check-result` and the same ID.
  describe('the re-arm check (step 8b-ii)', () => {
    type CheckOptions = Parameters<NonNullable<CoreDeps['checkNothingRests']>>[0];
    const NOT_RUNNING = "re-arm check: could not be made (the core is not running its work)";
    const BAD_ID = 're-arm check: a request with an unusable ID was dropped';
    const results = (): CoreToMain[] => control.posted.filter((m) => m.type === 'rest-check-result');
    const ask = (id: unknown, groups: unknown = ['G1']): void => control.deliver({ type: 'rest-check', id, groups });
    let calls: CheckOptions[];
    let impl: (o: CheckOptions) => Promise<'none' | 'rests' | 'unchecked'>;
    const standIn: NonNullable<CoreDeps['checkNothingRests']> = (o) => {
      calls.push(o);
      return impl(o);
    };
    const ledgerStub = { begin: () => undefined, record: () => undefined, stop: async () => undefined } as unknown as LedgerServiceLike;
    const begin = (over: Partial<CoreDeps> = {}): void => startWithStorage({ checkNothingRests: standIn, startLedger: () => ledgerStub, ...over });

    beforeEach(() => {
      calls = [];
      impl = async () => 'none';
    });

    it('answers `unchecked` at once before init, without calling the check', () => {
      begin();
      ask(7);
      expect(results()).toEqual([{ type: 'rest-check-result', id: 7, outcome: 'unchecked' }]);
      expect(lines('re-arm check:')).toEqual([NOT_RUNNING]);
      expect(calls).toEqual([]);
    });

    it('answers `unchecked` at once after a refused or a failed init, without calling the check', () => {
      begin();
      init({ environment: 'staging' });
      expect(exit).toHaveBeenCalledWith(1);
      ask(1);
      expect(results()).toEqual([{ type: 'rest-check-result', id: 1, outcome: 'unchecked' }]);
      expect(lines('re-arm check:')).toEqual([NOT_RUNNING]);
      expect(calls).toEqual([]);
    });

    it('answers `unchecked` at once once the shutdown began, without calling the check', async () => {
      begin();
      init();
      control.deliver({ type: 'shutdown' });
      ask(9);
      expect(results()).toEqual([{ type: 'rest-check-result', id: 9, outcome: 'unchecked' }]);
      expect(lines('re-arm check:')).toEqual([NOT_RUNNING]);
      expect(calls).toEqual([]);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it.each([
      ['a string', '5'],
      ['a fraction', 1.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['a number past the safe integers', 2 ** 53],
      ['null', null],
      ['an object', {}],
      ['missing', undefined],
    ])('drops a request whose ID is %s, with one line, before and after init', async (_name, id) => {
      begin();
      ask(id); // before init
      init();
      ask(id); // after a good init
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(results()).toEqual([]);
      expect(lines('re-arm check:')).toEqual([BAD_ID, BAD_ID]);
      expect(calls).toEqual([]);
    });

    it('drops a request with no ID at all', () => {
      begin();
      init();
      control.deliver({ type: 'rest-check', groups: ['G1'] });
      expect(results()).toEqual([]);
      expect(lines('re-arm check:')).toEqual([BAD_ID]);
      expect(calls).toEqual([]);
    });

    it('accepts the safe-integer extremes and zero and negative IDs', async () => {
      begin();
      init();
      for (const id of [0, -3, Number.MAX_SAFE_INTEGER]) ask(id);
      await until(() => results().length === 3, 'the answers');
      expect(results().map((m) => (m as { id: number }).id)).toEqual([0, -3, Number.MAX_SAFE_INTEGER]);
      expect(lines('re-arm check:')).toEqual([]);
    });

    it("calls the check once per request after a good init, with the run's order client and ledger and the request's groups as they came", async () => {
      begin();
      init({ synthetic: false });
      const groups = ['G1', 'G2'];
      ask(4, groups);
      expect(calls).toHaveLength(1);
      const o = calls[0]!;
      expect(o.synthetic).toBe(false);
      expect(o.orders).toBe(ORDER_CLIENT);
      expect(o.ledger).toBe(ledgerStub);
      expect(o.groups).toBe(groups);
      await until(() => results().length === 1, 'the answer');
      expect(calls).toHaveLength(1);
      expect(lines('re-arm check:')).toEqual([]);
    });

    it('gives the check a groups value that is not a list as it came, and one that is missing as undefined', () => {
      begin();
      init();
      ask(1, 'not a list');
      control.deliver({ type: 'rest-check', id: 2 }); // no `groups` field
      expect(calls.map((c) => c.groups)).toEqual(['not a list', undefined]);
    });

    it('gives the check no ledger when the run has none', () => {
      begin({ startLedger: undefined });
      init();
      ask(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.ledger).toBeUndefined();
      expect(calls[0]!.orders).toBe(ORDER_CLIENT);
    });

    it('without a stand-in, the real check answers `unchecked` when it cannot be made (a real run with no ledger)', async () => {
      startWithStorage({ startLedger: undefined });
      init({ synthetic: false });
      ask(5);
      await until(() => results().length === 1, 'the answer');
      expect(results()).toEqual([{ type: 'rest-check-result', id: 5, outcome: 'unchecked' }]);
      expect(calls).toEqual([]);
    });

    it("gives the check the run's synthetic flag (a simulated run)", async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      begin();
      init({ synthetic: true });
      await until(() => fakeKeeper.builds.length === 1, 'the keeper');
      ask(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.synthetic).toBe(true);
      expect(calls[0]!.orders).toBe(ORDER_CLIENT);
    });

    it.each(['none', 'rests', 'unchecked'] as const)("relays the check's answer `%s` with the request's ID", async (outcome) => {
      impl = async () => outcome;
      begin();
      init();
      ask(12);
      await until(() => results().length === 1, 'the answer');
      expect(results()).toEqual([{ type: 'rest-check-result', id: 12, outcome }]);
      expect(lines('re-arm check:')).toEqual([]);
    });

    it("sends the check's lines to main as diagnostics, as they are", () => {
      impl = async (o) => {
        o.log("re-arm check: none of improvedbroccoli's orders rests on Kalshi");
        return 'none';
      };
      begin();
      init();
      ask(1);
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: "re-arm check: none of improvedbroccoli's orders rests on Kalshi" });
    });

    it('answers `unchecked` when the check rejects', async () => {
      impl = async () => {
        throw new Error('KXSECRET boom');
      };
      begin();
      init();
      ask(3);
      await until(() => results().length === 1, 'the answer');
      expect(results()).toEqual([{ type: 'rest-check-result', id: 3, outcome: 'unchecked' }]);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      expect(exit).not.toHaveBeenCalled();
    });

    it('answers `unchecked` when the check throws at once', async () => {
      impl = () => {
        throw new Error('KXSECRET boom');
      };
      begin();
      init();
      expect(() => ask(3)).not.toThrow();
      await until(() => results().length === 1, 'the answer');
      expect(results()).toEqual([{ type: 'rest-check-result', id: 3, outcome: 'unchecked' }]);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      expect(exit).not.toHaveBeenCalled();
    });

    it('answers two requests each with its own answer and ID, even when they finish out of order', async () => {
      const gates: Array<(o: 'none' | 'rests' | 'unchecked') => void> = [];
      impl = () => new Promise((resolve) => gates.push(resolve));
      begin();
      init();
      ask(1, ['A']);
      ask(2, ['B']);
      expect(calls.map((c) => c.groups)).toEqual([['A'], ['B']]);
      expect(results()).toEqual([]);
      gates[1]!('rests');
      await until(() => results().length === 1, 'the second answer');
      expect(results()).toEqual([{ type: 'rest-check-result', id: 2, outcome: 'rests' }]);
      gates[0]!('none');
      await until(() => results().length === 2, 'the first answer');
      expect(results()).toEqual([
        { type: 'rest-check-result', id: 2, outcome: 'rests' },
        { type: 'rest-check-result', id: 1, outcome: 'none' },
      ]);
      expect(calls).toHaveLength(2);
    });

    it('answers one request that fails and another that succeeds, each on its own', async () => {
      let n = 0;
      impl = async () => {
        n += 1;
        if (n === 1) throw new Error('boom');
        return 'rests';
      };
      begin();
      init();
      ask(1);
      ask(2);
      await until(() => results().length === 2, 'the answers');
      expect(results()).toEqual([
        { type: 'rest-check-result', id: 1, outcome: 'unchecked' },
        { type: 'rest-check-result', id: 2, outcome: 'rests' },
      ]);
    });

    it('a failure to post the answer is logged as a fixed phrase and harms nothing', async () => {
      impl = async () => 'none';
      begin();
      init();
      const realPost = control.postMessage.bind(control);
      let failNext = true;
      control.postMessage = (m: CoreToMain) => {
        if (failNext && m.type === 'rest-check-result') {
          failNext = false;
          throw new Error('the port is closed');
        }
        realPost(m);
      };
      ask(1);
      await until(() => logs.includes('the re-arm check could not be answered'), 'the log line');
      expect(exit).not.toHaveBeenCalled();
      ask(2);
      await until(() => results().length === 1, 'the next answer');
      expect(results()).toEqual([{ type: 'rest-check-result', id: 2, outcome: 'none' }]);
    });
  });
});

// The trade ledger (docs/ledger.md; step 6a): built at a good `init` before the live module, given the private feed's fills, stopped in the shutdown.
describe('the trade ledger in the core', () => {
  interface FakeLedger {
    starts: Parameters<NonNullable<CoreDeps['startLedger']>>[0][];
    /** Events across the ledger and the live stand-in, in order. */
    order: string[];
    records: Parameters<LedgerServiceLike['record']>[0][];
    /** The audit rows the ledger was given, in order. */
    audits: Parameters<LedgerServiceLike['addAudit']>[0][];
    /** What `addAudit` answers after it has noted the row (default: `'added'`); a test makes it never answer. */
    auditImpl?: () => Promise<'added'>;
    /** What `stop` does; a test makes it slow or never-ending. */
    stopImpl: () => Promise<void>;
    throwOnStart: boolean;
    throwOnBegin: boolean;
    /** What `isReady` answers (default true). */
    ready: boolean;
    /** The arguments of each `marketFills` call, in order. */
    marketFillsCalls: unknown[][];
    seam: NonNullable<CoreDeps['startLedger']>;
  }

  function makeFakeLedger(): FakeLedger {
    const f: FakeLedger = {
      ready: true,
      marketFillsCalls: [],
      starts: [],
      order: [],
      records: [],
      audits: [],
      stopImpl: async () => undefined,
      throwOnStart: false,
      throwOnBegin: false,
      seam: (o) => {
        if (f.throwOnStart) throw new Error('C:\\secret\\ledger.db is locked');
        f.starts.push(o);
        return {
          begin: () => {
            f.order.push('ledger begin');
            if (f.throwOnBegin) throw new Error('C:\\secret\\ledger.db is locked');
          },
          record: (input) => {
            f.records.push(input);
          },
          isReady: () => f.ready,
          pending: () => 0,
          addRecord: () => undefined as never,
          latestRecordTimeMs: () => undefined as never,
          fillSubaccounts: () => undefined as never,
          getRecordVersions: () => undefined as never,
          fillsSince: () => undefined as never,
          marketFills: async (...args) => {
            f.marketFillsCalls.push(args);
            return [];
          },
          backUpDaily: () => undefined as never,
          addAudit: async (row) => {
            f.audits.push(row);
            return f.auditImpl === undefined ? ('added' as const) : f.auditImpl();
          },
          addOrderStep: () => undefined as never,
          orderKeyFor: () => undefined as never,
          getOrder: () => undefined as never,
          commitOrder: () => undefined as never,
          openOrders: () => undefined as never,
          dayCost: () => undefined as never,
          latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
          stop: () => {
            f.order.push('ledger stop');
            return f.stopImpl();
          },
        };
      },
    };
    return f;
  }

  let fakeLedger: FakeLedger;
  beforeEach(() => {
    fakeLedger = makeFakeLedger();
  });

  /** Starts the core with the ledger stand-in, and the live stand-in noting its start and its synchronous stop in the same list. */
  function startWithLedger(over: Partial<CoreDeps> = {}): void {
    start({
      startLedger: fakeLedger.seam,
      startLive: (o) => {
        fakeLedger.order.push('live start');
        const wiring = fakeLive.start(o);
        const stopSync = wiring.stopSync.bind(wiring);
        wiring.stopSync = () => {
          fakeLedger.order.push('live stopSync');
          stopSync();
        };
        return wiring;
      },
      ...over,
    });
  }
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);
  const FILL = { sentinel: 'a fill' } as never;

  it("answers the page's fills from the ledger's market read of the trading account, and not while the ledger is not ready or no account is set; the workspace loads empty", async () => {
    startWithLedger();
    init();
    const port = attach();
    port.send({ type: 'fills', id: 1, ticker: 'KXE-1-A', fromTs: 1_799_000_000 });
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'the fills are not available' }); // ready, but no keys message yet: no account
    control.deliver({ type: 'keys', read: null, trading: null, subaccount: 7 });
    fakeLedger.ready = false;
    port.send({ type: 'fills', id: 2, ticker: 'KXE-1-A', fromTs: 1_799_000_000 });
    expect(await port.reply(2)).toEqual({ type: 'error', id: 2, message: 'the fills are not available' });
    expect(fakeLedger.marketFillsCalls).toEqual([]);
    fakeLedger.ready = true;
    port.send({ type: 'fills', id: 3, ticker: 'KXE-1-A', fromTs: 1_799_000_000 });
    expect(await port.reply(3)).toEqual({ type: 'fills-result', id: 3, ticker: 'KXE-1-A', fills: [] });
    expect(fakeLedger.marketFillsCalls).toEqual([['KXE-1-A', 1_799_000_000_000, 2000, 7]]);
    port.send({ type: 'workspace-load', id: 4 });
    expect(await port.reply(4)).toEqual({ type: 'workspace', id: 4, workspace: null });
  });

  it("builds the ledger with the environment's file at init, begins it and starts the live module after it", () => {
    startWithLedger();
    expect(fakeLedger.starts).toEqual([]);
    init({ environment: 'production' });
    expect(fakeLedger.starts).toHaveLength(1);
    expect(fakeLedger.starts[0]).toMatchObject({ environment: 'production', file: path.join(tmp.dir, 'production', 'ledger.db') });
    expect(fakeLedger.order.slice(0, 2)).toEqual(['ledger begin', 'live start']);
  });

  it('builds none without a seam or a worker path, and none when init is refused', () => {
    start();
    init();
    expect(fakeLive.privateListeners).toHaveLength(2); // the order group keeper's and the gateway's fill-time listener only: no ledger's
    startWithLedger();
    init({ environment: 'staging' });
    expect(fakeLedger.starts).toEqual([]);
  });

  it("gives a fill the private feed hears to the ledger: source 'feed', Kalshi's text as received, and the core's time", () => {
    startWithLedger();
    init();
    expect(fakeLive.privateListeners).toHaveLength(3); // the ledger's, then the order group keeper's, then the gateway's fill-time listener
    const before = Date.now();
    void fakeLive.privateListeners[0]!({ kind: 'fill', fill: FILL, raw: '{"type":"fill","raw":"as received"}' } as unknown as PrivateEvent);
    const after = Date.now();
    expect(fakeLedger.records).toHaveLength(1);
    const rec = fakeLedger.records[0]!;
    expect(rec.source).toBe('feed');
    expect(rec.raw).toBe('{"type":"fill","raw":"as received"}');
    expect(rec.fill).toBe(FILL);
    expect(rec.receivedAtMs).toBeGreaterThanOrEqual(before);
    expect(rec.receivedAtMs).toBeLessThanOrEqual(after);
  });

  it('gives it no other private event', () => {
    startWithLedger();
    init();
    const listener = fakeLive.privateListeners[0]!;
    for (const e of [
      { kind: 'order', order: {} },
      { kind: 'group', update: {} },
      { kind: 'stream-start', channel: 'fill' },
      { kind: 'missed', channel: undefined, why: 'unreadable' },
      { kind: 'state', state: 'live' },
    ]) void listener(e as unknown as PrivateEvent);
    expect(fakeLedger.records).toEqual([]);
  });

  it('registers the listener before any keys message can give the feed a key', () => {
    startWithLedger();
    init();
    expect(fakeLive.readKeysAtPrivateListen).toEqual([0, 0, 0]); // the ledger's listener, the order group keeper's, and the gateway's fill-time listener
    expect(fakeLive.readKeys).toEqual([]);
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(fakeLive.readKeys).toHaveLength(1);
  });

  it('tells main in a fixed phrase, and goes on, when the ledger cannot be built', () => {
    fakeLedger.throwOnStart = true;
    startWithLedger();
    init();
    expect(diagnostics()).toContain('ledger: could not be started');
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeLive.started).toHaveLength(1); // the live module started
    expect(fakeLive.privateListeners).toHaveLength(2); // no ledger's listener: the order group keeper's and the gateway's fill-time listener only
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(fakeLive.readKeys).toHaveLength(1); // and the core answers its messages
  });

  it('says the same, and gives it no fills, when the ledger cannot begin', () => {
    fakeLedger.throwOnBegin = true;
    startWithLedger();
    init();
    expect(diagnostics()).toContain('ledger: could not be started');
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeLive.started).toHaveLength(1);
    expect(fakeLive.privateListeners).toHaveLength(2); // no ledger's listener: the order group keeper's and the gateway's fill-time listener only
  });

  it('gives a ledger that could not begin no later fill, and its shutdown is safe and does not stop it', async () => {
    fakeLedger.throwOnBegin = true;
    startWithLedger();
    init();
    expect(diagnostics()).toContain('ledger: could not be started');
    for (const l of fakeLive.privateListeners) void l({ kind: 'fill', fill: FILL, raw: '{}' } as unknown as PrivateEvent);
    expect(fakeLedger.records).toEqual([]);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.records).toEqual([]);
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(0); // it was dropped: nothing to stop
  });

  it("answers only once a slow ledger stop has settled, with no owner's files (a failed init), and within the bound", async () => {
    let release!: () => void;
    fakeLedger.stopImpl = () => new Promise<void>((r) => (release = r));
    fakeLive.throwOnFeedListen = true;
    startWithLedger();
    attach(); // its channel is built again at init, with the hub, and that throws: no owner's files, but the ledger had started
    init();
    expect(exit).toHaveBeenCalledWith(1);
    const t0 = Date.now();
    control.deliver({ type: 'shutdown' });
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(control.count('shutdown-complete')).toBe(0); // the answer waits for the ledger's stop
    release();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("tells main the ledger's lines, each starting `ledger: `", () => {
    startWithLedger();
    init();
    fakeLedger.starts[0]!.log('ledger: ready');
    fakeLedger.starts[0]!.log('worker started');
    expect(diagnostics()).toEqual(expect.arrayContaining(['ledger: ready', 'ledger: worker started']));
  });

  describe("main's audit rows (step 9c-iii)", () => {
    const EARLY_DROPPED = 'audit rows came before the ledger was up and were dropped';
    const UNREADABLE = 'an audit row from main could not be read';
    const LATE = 'ledger: audit rows came after the shutdown began and were not written';
    const mainRow = (n: number): Record<string, unknown> => ({ type: 'audit', atMs: 1_000 + n, kind: 'lock', outcome: 'locked' });

    it("gives main's message to the ledger as a row with source 'main', its fields exact, and a code only when it came with one", async () => {
      startWithLedger();
      init();
      control.deliver({ type: 'audit', atMs: 1_700_000_000_000, kind: 'latch', outcome: 'latched', code: 'tray' });
      control.deliver({ type: 'audit', atMs: 1_700_000_000_500, kind: 'unlock', outcome: 'unlocked' });
      await until(() => fakeLedger.audits.length === 2, 'both rows');
      expect(fakeLedger.audits).toEqual([
        { atMs: 1_700_000_000_000, source: 'main', kind: 'latch', outcome: 'latched', code: 'tray' },
        { atMs: 1_700_000_000_500, source: 'main', kind: 'unlock', outcome: 'unlocked' },
      ]);
      expect('code' in fakeLedger.audits[1]!).toBe(false);
      expect(logs).not.toContain(UNREADABLE);
    });

    it('does not take a code that is not text', async () => {
      startWithLedger();
      init();
      control.deliver({ type: 'audit', atMs: 5, kind: 'lock', outcome: 'locked', code: 7 });
      await until(() => fakeLedger.audits.length === 1, 'the row');
      expect(fakeLedger.audits[0]).toEqual({ atMs: 5, source: 'main', kind: 'lock', outcome: 'locked' });
    });

    it('holds a row that comes before the ledger is up, and writes it once the ledger is built, in order', async () => {
      startWithLedger();
      control.deliver(mainRow(1));
      control.deliver(mainRow(2));
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toEqual([]);
      init();
      control.deliver(mainRow(3));
      await until(() => fakeLedger.audits.length === 3, 'the three rows');
      expect(fakeLedger.audits.map((r) => r.atMs)).toEqual([1_001, 1_002, 1_003]);
      expect(logs).not.toContain(EARLY_DROPPED);
    });

    it('holds 100 early rows, drops the 101st and later with one line, and writes the 100 once the ledger is up', async () => {
      startWithLedger();
      for (let n = 1; n <= 100; n++) control.deliver(mainRow(n));
      expect(logs).not.toContain(EARLY_DROPPED);
      control.deliver(mainRow(101));
      control.deliver(mainRow(102));
      expect(logs.filter((l) => l === EARLY_DROPPED)).toHaveLength(1);
      init();
      await until(() => fakeLedger.audits.length === 100, 'the held rows');
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toHaveLength(100);
      expect(fakeLedger.audits.map((r) => r.atMs)).toEqual(Array.from({ length: 100 }, (_v, i) => 1_001 + i));
      expect(logs.filter((l) => l === EARLY_DROPPED)).toHaveLength(1);
    });

    it.each([
      ['no time', { type: 'audit', kind: 'lock', outcome: 'locked' }],
      ['a time that is text', { type: 'audit', atMs: '5', kind: 'lock', outcome: 'locked' }],
      ['no kind', { type: 'audit', atMs: 5, outcome: 'locked' }],
      ['a kind that is a number', { type: 'audit', atMs: 5, kind: 3, outcome: 'locked' }],
      ['no outcome', { type: 'audit', atMs: 5, kind: 'lock' }],
      ['an outcome that is null', { type: 'audit', atMs: 5, kind: 'lock', outcome: null }],
    ])('logs one fixed line for a message with %s, and writes nothing', async (_name, bad) => {
      startWithLedger();
      init();
      control.deliver(bad);
      expect(logs.filter((l) => l === UNREADABLE)).toHaveLength(1);
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toEqual([]);
    });

    it('logs the line for a malformed message before the ledger is up too, and holds nothing for it', async () => {
      startWithLedger();
      control.deliver({ type: 'audit', atMs: 'x', kind: 'lock', outcome: 'locked' });
      expect(logs.filter((l) => l === UNREADABLE)).toHaveLength(1);
      init();
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toEqual([]);
    });

    it('says at the shutdown how many rows were not yet written, and writes none after the stop', async () => {
      fakeLedger.auditImpl = () => new Promise<'added'>(() => undefined); // the ledger never answers: the rows stay queued
      startWithLedger();
      init();
      for (let n = 1; n <= 3; n++) control.deliver(mainRow(n));
      await until(() => fakeLedger.audits.length === 1, 'the first write');
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(diagnostics().filter((d) => d.includes('audit rows not yet written'))).toEqual(['ledger: 3 audit rows not yet written at shutdown']);
      expect(diagnostics().filter((d) => d === LATE)).toEqual([]);
      control.deliver(mainRow(4));
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toHaveLength(1); // nothing after the stop
      expect(diagnostics().filter((d) => d === LATE)).toEqual([LATE]); // and the first one after it is said
      control.deliver(mainRow(5));
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toHaveLength(1);
      expect(diagnostics().filter((d) => d === LATE)).toEqual([LATE]); // once only
    });

    it('says nothing at the shutdown when every row was written, and takes no row after it', async () => {
      startWithLedger();
      init();
      control.deliver(mainRow(1));
      await until(() => fakeLedger.audits.length === 1, 'the row');
      await new Promise<void>((r) => setTimeout(r, 20));
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(diagnostics().filter((d) => d.includes('audit rows'))).toEqual([]);
      control.deliver(mainRow(2));
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toHaveLength(1);
      expect(diagnostics().filter((d) => d === LATE)).toEqual([LATE]);
    });

    describe("the writer's life (built after the ledger begins, stopped once, before the ledger)", () => {
      const NOT_WRITTEN = 'audit rows not yet written';
      beforeEach(() => {
        auditProbe.throwOnBuild = false;
        auditProbe.throwOnAdd = false;
        auditProbe.builds = 0;
        auditProbe.adds = 0;
        auditProbe.stops = 0;
        auditProbe.note = (what) => fakeLedger.order.push(what);
      });
      afterEach(() => {
        auditProbe.throwOnBuild = false;
        auditProbe.throwOnAdd = false;
        auditProbe.note = undefined;
      });

      it("builds the writer once the ledger is begun, and stops it in the shutdown's synchronous step after the live module's and before the ledger's, once", async () => {
        startWithLedger();
        init();
        control.deliver(mainRow(1));
        expect(auditProbe.builds).toBe(1);
        expect(fakeLedger.order.slice(0, 3)).toEqual(['ledger begin', 'audit built', 'live start']);
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 2, 'both answers');
        expect(auditProbe.stops).toBe(1); // the writer itself is stopped, once
        expect(fakeLedger.order.filter((x) => x === 'audit stop')).toHaveLength(1);
        expect(fakeLedger.order.indexOf('audit stop')).toBeGreaterThan(fakeLedger.order.indexOf('live stopSync'));
        expect(fakeLedger.order.indexOf('audit stop')).toBeLessThan(fakeLedger.order.indexOf('ledger stop'));
        // and a row after it is turned away without reaching the writer
        const addsBefore = auditProbe.adds;
        control.deliver(mainRow(2));
        expect(auditProbe.adds).toBe(addsBefore);
        expect(diagnostics().filter((d) => d === LATE)).toEqual([LATE]);
      });

      it('builds no writer when the ledger cannot be begun', () => {
        fakeLedger.throwOnBegin = true;
        startWithLedger();
        init();
        expect(diagnostics()).toContain('ledger: could not be started');
        expect(auditProbe.builds).toBe(0);
      });

      it('builds no writer when a quit begins while the ledger is being built', async () => {
        startWithLedger({
          startLedger: (o) => {
            control.deliver({ type: 'shutdown' });
            return fakeLedger.seam(o);
          },
        });
        init();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(auditProbe.builds).toBe(0);
        control.deliver(mainRow(1));
        expect(auditProbe.adds).toBe(0);
        expect(fakeLedger.audits).toEqual([]);
      });

      it('tells main with one fixed line, and goes on, when the writer cannot be built', () => {
        auditProbe.throwOnBuild = true;
        startWithLedger();
        init();
        expect(diagnostics().filter((d) => d === 'ledger: the audit log could not be started')).toHaveLength(1);
        expect(exit).not.toHaveBeenCalled();
        expect(fakeLedger.order).toContain('live start');
        expect(JSON.stringify([logs, control.posted])).not.toContain('build failed');
      });

      it('logs one fixed line, and takes the next row, when the writer cannot queue a row', () => {
        auditProbe.throwOnAdd = true;
        startWithLedger();
        init();
        expect(() => control.deliver(mainRow(1))).not.toThrow();
        expect(logs.filter((l) => l === 'an audit row could not be queued')).toHaveLength(1);
        control.deliver(mainRow(2));
        expect(logs.filter((l) => l === 'an audit row could not be queued')).toHaveLength(2);
        expect(auditProbe.adds).toBe(2);
        expect(JSON.stringify([logs, control.posted])).not.toContain('add failed');
      });

      it('stops the writer at once when init fails after the ledger started, says its one unwritten row, takes no row after, and does not stop it again at the shutdown', async () => {
        fakeLedger.auditImpl = () => new Promise<'added'>(() => undefined); // the ledger never answers: the row stays queued
        fakeLive.throwOnFeedListen = true;
        startWithLedger();
        attach();
        control.deliver(mainRow(1)); // held until the writer is built
        init();
        expect(exit).toHaveBeenCalledWith(1);
        expect(auditProbe.stops).toBe(1); // at once, not left to a shutdown that may never come
        expect(fakeLedger.order).toEqual(['ledger begin', 'audit built', 'live start', 'live stopSync', 'audit stop', 'ledger stop']);
        expect(diagnostics().filter((d) => d.includes(NOT_WRITTEN))).toEqual(['ledger: 1 audit rows not yet written at shutdown']); // one row is said too
        expect(fakeLedger.audits).toHaveLength(1);
        control.deliver(mainRow(2));
        expect(auditProbe.adds).toBe(1); // the row after the stop does not reach the writer
        expect(fakeLedger.audits).toHaveLength(1);
        expect(diagnostics().filter((d) => d === LATE)).toEqual([LATE]);
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(auditProbe.stops).toBe(1);
        expect(diagnostics().filter((d) => d.includes(NOT_WRITTEN))).toHaveLength(1);
      });

      it('stops the writer at once when the private feed cannot be listened to, takes no row after, and does not stop it again at the shutdown', async () => {
        fakeLedger.auditImpl = () => new Promise<'added'>(() => undefined);
        fakeLive.throwOnPrivateListen = true;
        startWithLedger();
        control.deliver(mainRow(1));
        control.deliver(mainRow(2));
        init();
        expect(auditProbe.stops).toBe(1);
        expect(fakeLedger.order).toEqual(['ledger begin', 'audit built', 'live start', 'audit stop', 'ledger stop']);
        expect(diagnostics().filter((d) => d.includes(NOT_WRITTEN))).toEqual(['ledger: 2 audit rows not yet written at shutdown']);
        const addsBefore = auditProbe.adds;
        control.deliver(mainRow(3));
        expect(auditProbe.adds).toBe(addsBefore);
        expect(fakeLedger.audits).toHaveLength(1);
        expect(diagnostics().filter((d) => d === LATE)).toEqual([LATE]);
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(auditProbe.stops).toBe(1);
        expect(diagnostics().filter((d) => d.includes(NOT_WRITTEN))).toHaveLength(1);
      });
    });
  });

  it('keeps going, with a fixed phrase, when the private feed cannot be listened to, and stops the ledger so none is left looking ready', async () => {
    fakeLive.throwOnPrivateListen = true;
    startWithLedger();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeLive.started).toHaveLength(1);
    expect(fakeLedger.order).toEqual(['ledger begin', 'live start', 'ledger stop']); // stopped at once, not left to the shutdown
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(fakeLive.readKeys).toHaveLength(1); // the core goes on and answers its messages
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1); // and the shutdown does not stop it again
  });

  it('answers only once a ledger stopped after a failed registration has stopped, within the bound', async () => {
    let release!: () => void;
    fakeLedger.stopImpl = () => new Promise<void>((r) => (release = r));
    fakeLive.throwOnPrivateListen = true;
    startWithLedger();
    init();
    control.deliver({ type: 'shutdown' });
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(control.count('shutdown-complete')).toBe(0); // the shutdown waits for the same stop
    release();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1);
  });

  it("stops the ledger after the live module's synchronous stop, and answers only once it has stopped", async () => {
    let release!: () => void;
    fakeLedger.stopImpl = () => new Promise<void>((r) => (release = r));
    startWithLedger();
    init();
    const post = control.postMessage.bind(control);
    control.postMessage = (m) => {
      if (m.type === 'shutdown-complete') fakeLedger.order.push('answer');
      post(m);
    };
    control.deliver({ type: 'shutdown' });
    await until(() => fakeLedger.order.includes('ledger stop'), 'the ledger stop');
    expect(fakeLedger.order.indexOf('live stopSync')).toBeGreaterThan(fakeLedger.order.indexOf('live start'));
    expect(fakeLedger.order.indexOf('ledger stop')).toBeGreaterThan(fakeLedger.order.indexOf('live stopSync')); // after the live module's synchronous stop
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(control.count('shutdown-complete')).toBe(0); // and the answer waits for the ledger
    release();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.slice(-2)).toEqual(['ledger stop', 'answer']);
  });

  it("stops the ledger once, after the live module's synchronous stop, when init fails after the ledger started, and main hears only the fixed lines", async () => {
    fakeLive.throwOnFeedListen = true;
    startWithLedger();
    attach(); // its channel is built again at init, with the hub, and that throws: the ledger and the live module had started
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(fakeLedger.order).toEqual(['ledger begin', 'live start', 'live stopSync', 'ledger stop']); // at once, not left to a shutdown that may never come
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1);
    expect(diagnostics()).toEqual(['init failed: the saved files could not be set up']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('listen failed');
  });

  it("stops the ledger once, and in the same timed step as the storage's stop", async () => {
    let storageStops = 0;
    startWithLedger({
      storageWorkerPath: 'storage-worker.cjs',
      startStorage: () => ({
        service: {} as never,
        stop: () => {
          storageStops += 1;
          return Promise.resolve();
        },
      }),
    });
    init();
    control.deliver({ type: 'shutdown' });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'both answers');
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1);
    expect(storageStops).toBe(1);
  });

  it('does not let a ledger stop that never settles hold the shutdown past its bound', async () => {
    shutdownProbe.timeoutMs = 300;
    fakeLedger.stopImpl = () => new Promise<void>(() => undefined);
    startWithLedger();
    init();
    const t0 = Date.now();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer', 3000);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('answers within the bound, with a fixed line, when the ledger stop rejects', async () => {
    fakeLedger.stopImpl = () => Promise.reject(new Error('C:\\secret\\ledger.db is locked'));
    startWithLedger();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the ledger could not be stopped cleanly');
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });

  it('stops nothing when init never came', async () => {
    startWithLedger();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order).toEqual([]);
  });
});

// The hourly account-records reader (docs/ledger.md; step 6b): built once with the REST client and the ledger, signing with the read key the core holds,
// and stopped in the shutdown's synchronous step ahead of the ledger. The reader is a stand-in (`ledger/account-records.test.ts` covers the real one).
describe('the account records in the core', () => {
  const READ_ID = 'a1b2c3d4-0000-4000-8000-readkeyid-0001';
  const READ = { keyId: READ_ID, pem: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });

  interface Seen {
    options: Parameters<NonNullable<CoreDeps['startAccountRecords']>>[0][];
    /** Events across the reader and the ledger, in order. */
    order: string[];
    throwOnBuild: boolean;
    throwOnStart: boolean;
    throwOnStop: boolean;
  }
  let seen: Seen;
  let ledgerStub: LedgerServiceLike;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);

  beforeEach(() => {
    seen = { options: [], order: [], throwOnBuild: false, throwOnStart: false, throwOnStop: false };
    ledgerStub = {
      begin: () => undefined,
      record: () => undefined,
      isReady: () => true,
      pending: () => 0,
      addRecord: () => undefined as never,
      latestRecordTimeMs: () => undefined as never,
      fillSubaccounts: () => undefined as never,
      getRecordVersions: () => undefined as never,
      fillsSince: () => undefined as never,
      marketFills: () => undefined as never,
      backUpDaily: () => undefined as never,
      addAudit: async () => 'added' as const,
      addOrderStep: () => undefined as never,
      orderKeyFor: () => undefined as never,
      getOrder: () => undefined as never,
      commitOrder: () => undefined as never,
      openOrders: () => undefined as never,
      dayCost: () => undefined as never,
      latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
      stop: async () => {
        seen.order.push('ledger stop');
      },
    };
  });

  const readerSeam: NonNullable<CoreDeps['startAccountRecords']> = (opts) => {
    if (seen.throwOnBuild) throw new Error('C:\\secret\\records.db is locked');
    seen.options.push(opts);
    return {
      start: () => {
        seen.order.push('records start');
        if (seen.throwOnStart) throw new Error('C:\\secret\\records.db is locked');
      },
      stop: () => {
        seen.order.push('records stop');
        if (seen.throwOnStop) throw new Error('C:\\secret\\records.db is locked');
      },
    };
  };

  /** The core with a storage (so the REST client is built), the ledger stand-in and the reader stand-in. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, startLedger: () => ledgerStub, startAccountRecords: readerSeam, ...over });

  it('builds the reader at a good init with the REST client and the ledger, and starts it once', () => {
    begin();
    expect(seen.options).toEqual([]);
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.client).toBe(REST_CLIENT);
    expect(seen.options[0]!.ledger).toBe(ledgerStub);
    expect(seen.order).toEqual(['records start']);
    init(); // a second init is ignored
    expect(seen.options).toHaveLength(1);
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(fakeCatalog.starts).toHaveLength(1); // the REST client exists
    expect(seen.options).toEqual([]);
  });

  it('builds it, and stops it at shutdown, although the storage did not start (the catalog does not)', async () => {
    start({ startLedger: () => ledgerStub, startAccountRecords: readerSeam });
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.client).toBe(REST_CLIENT);
    expect(seen.order).toEqual(['records start']);
    expect(fakeCatalog.starts).toEqual([]);
    expect(logs.filter((l) => l === 'the catalog does not start: the storage did not start')).toHaveLength(1);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['records start', 'records stop', 'ledger stop']);
  });

  it('builds none when the REST client cannot be built, and the catalog line is as before', () => {
    fakeCatalog.throwOnRest = true;
    begin();
    init();
    expect(fakeCatalog.restCalls).toHaveLength(1);
    expect(seen.options).toEqual([]);
    expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
    expect(fakeCatalog.starts).toEqual([]);
  });

  it('builds none with neither a ledger nor a storage', () => {
    start({ startAccountRecords: readerSeam });
    init();
    expect(seen.options).toEqual([]);
    expect(fakeCatalog.restCalls).toEqual([]);
  });

  it('builds none when init is refused', () => {
    begin();
    init({ environment: 'staging' });
    expect(seen.options).toEqual([]);
  });

  it('builds none when the ledger was dropped for not hearing the private feed', () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(seen.options).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
  });

  it('gives the reader the read key the keys messages set: a good key gives its auth, null or a bad one gives none, and no key text is logged', () => {
    begin();
    init();
    const auth = seen.options[0]!.auth;
    expect(auth()).toBeUndefined(); // no key yet
    control.deliver({ type: 'keys', read: READ, trading: null });
    expect(auth()?.keyId).toBe(READ_ID);
    expect(typeof auth()?.signer.sign).toBe('function');
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(auth()).toBeUndefined();
    control.deliver({ type: 'keys', read: READ, trading: null });
    expect(auth()?.keyId).toBe(READ_ID);
    control.deliver({ type: 'keys', read: { keyId: READ_ID, pem: 'ZZSECRETPEMBODY' }, trading: null });
    expect(auth()).toBeUndefined(); // a key that cannot be loaded leaves no older key in use
    const text = JSON.stringify([logs, control.posted]);
    expect(text).not.toContain('ZZSECRET');
    expect(text).not.toContain(READ.pem);
    expect(text).not.toContain(READ_ID);
  });

  it('tells main one fixed line, and goes on, when the reader cannot be built', () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: account records could not be started');
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1); // the catalog started after it
    expect(fakeOrders.clients).toHaveLength(1);
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(fakeLive.readKeys).toHaveLength(1); // and the core answers its messages
  });

  it('says the same, stops the reader and goes on, when it cannot start', () => {
    seen.throwOnStart = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: account records could not be started');
    expect(seen.order).toEqual(['records start', 'records stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1);
  });

  it("stops the reader once, synchronously, ahead of the ledger's stop, at shutdown", async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['records start', 'records stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'the second answer');
    expect(seen.order.filter((x) => x === 'records stop')).toHaveLength(1);
  });

  it('answers the shutdown, with a fixed line, when the reader cannot be stopped', async () => {
    seen.throwOnStop = true;
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the account records could not be stopped cleanly');
    expect(seen.order).toEqual(['records start', 'records stop', 'ledger stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });

  it('stops the reader, then the ledger, once, when init fails after both started', async () => {
    fakeLive.throwOnFeedListen = true;
    begin();
    attach(); // its channel is built again at init, with the hub, and that throws: after the REST client and the reader were built
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(seen.order).toEqual(['records start', 'records stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['records start', 'records stop', 'ledger stop']); // none stopped twice
  });

  it('builds none, in a simulated run, once a quit has begun', async () => {
    begin();
    init({ synthetic: true });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.options).toEqual([]);
  });
});

// The year-end recorder (KaDesk's decisions 22 point 7 and 23 point 2; step 6b): built beside the account-records reader, under the same conditions, with the same
// read key, and stopped in the shutdown's synchronous step ahead of the ledger. The recorder is a stand-in (`ledger/year-end.test.ts` covers the real one).
describe('the year-end recorder in the core', () => {
  const READ_ID = 'a1b2c3d4-0000-4000-8000-readkeyid-0002';
  const READ = { keyId: READ_ID, pem: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });

  interface Seen {
    options: Parameters<NonNullable<CoreDeps['startYearEnd']>>[0][];
    /** Events across the recorder and the ledger, in order. */
    order: string[];
    throwOnBuild: boolean;
    throwOnStart: boolean;
    throwOnStop: boolean;
  }
  let seen: Seen;
  let ledgerStub: LedgerServiceLike;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);

  beforeEach(() => {
    seen = { options: [], order: [], throwOnBuild: false, throwOnStart: false, throwOnStop: false };
    ledgerStub = {
      begin: () => undefined,
      record: () => undefined,
      isReady: () => true,
      pending: () => 0,
      addRecord: () => undefined as never,
      latestRecordTimeMs: () => undefined as never,
      fillSubaccounts: () => undefined as never,
      getRecordVersions: () => undefined as never,
      fillsSince: () => undefined as never,
      marketFills: () => undefined as never,
      backUpDaily: () => undefined as never,
      addAudit: async () => 'added' as const,
      addOrderStep: () => undefined as never,
      orderKeyFor: () => undefined as never,
      getOrder: () => undefined as never,
      commitOrder: () => undefined as never,
      openOrders: () => undefined as never,
      dayCost: () => undefined as never,
      latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
      stop: async () => {
        seen.order.push('ledger stop');
      },
    };
  });

  const yearEndSeam: NonNullable<CoreDeps['startYearEnd']> = (opts) => {
    if (seen.throwOnBuild) throw new Error('C:\\secret\\year-end.db is locked');
    seen.options.push(opts);
    return {
      start: () => {
        seen.order.push('year-end start');
        if (seen.throwOnStart) throw new Error('C:\\secret\\year-end.db is locked');
      },
      stop: () => {
        seen.order.push('year-end stop');
        if (seen.throwOnStop) throw new Error('C:\\secret\\year-end.db is locked');
      },
    };
  };

  /** The core with a storage (so the REST client is built), the ledger stand-in and the recorder stand-in. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, startLedger: () => ledgerStub, startYearEnd: yearEndSeam, ...over });

  it('builds the recorder at a good init with the REST client and the ledger, and starts it once', () => {
    begin();
    expect(seen.options).toEqual([]);
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.client).toBe(REST_CLIENT);
    expect(seen.options[0]!.ledger).toBe(ledgerStub);
    expect(seen.order).toEqual(['year-end start']);
    init(); // a second init is ignored
    expect(seen.options).toHaveLength(1);
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(fakeCatalog.starts).toHaveLength(1); // the REST client exists
    expect(seen.options).toEqual([]);
  });

  it('builds it, and stops it at shutdown, although the storage did not start (the catalog does not)', async () => {
    start({ startLedger: () => ledgerStub, startYearEnd: yearEndSeam });
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.client).toBe(REST_CLIENT);
    expect(seen.order).toEqual(['year-end start']);
    expect(fakeCatalog.starts).toEqual([]);
    expect(logs.filter((l) => l === 'the catalog does not start: the storage did not start')).toHaveLength(1);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['year-end start', 'year-end stop', 'ledger stop']);
  });

  it('builds none when the REST client cannot be built, and the catalog line is as before', () => {
    fakeCatalog.throwOnRest = true;
    begin();
    init();
    expect(fakeCatalog.restCalls).toHaveLength(1);
    expect(seen.options).toEqual([]);
    expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
    expect(fakeCatalog.starts).toEqual([]);
  });

  it('builds none with neither a ledger nor a storage', () => {
    start({ startYearEnd: yearEndSeam });
    init();
    expect(seen.options).toEqual([]);
    expect(fakeCatalog.restCalls).toEqual([]);
  });

  it('builds none when init is refused', () => {
    begin();
    init({ environment: 'staging' });
    expect(seen.options).toEqual([]);
  });

  it('builds none when the ledger was dropped for not hearing the private feed', () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(seen.options).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
  });

  it('gives the recorder the read key the keys messages set, and logs no key text', () => {
    begin();
    init();
    const auth = seen.options[0]!.auth;
    expect(auth()).toBeUndefined(); // no key yet
    control.deliver({ type: 'keys', read: READ, trading: null });
    expect(auth()?.keyId).toBe(READ_ID);
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(auth()).toBeUndefined();
    const text = JSON.stringify([logs, control.posted]);
    expect(text).not.toContain(READ.pem);
    expect(text).not.toContain(READ_ID);
  });

  it('tells main one fixed line, and goes on, when the recorder cannot be built', () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: the year-end values could not be started');
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1); // the catalog started after it
    expect(fakeOrders.clients).toHaveLength(1);
  });

  it('says the same, stops the recorder and goes on, when it cannot start', () => {
    seen.throwOnStart = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: the year-end values could not be started');
    expect(seen.order).toEqual(['year-end start', 'year-end stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1);
  });

  it("stops the recorder once, synchronously, ahead of the ledger's stop, at shutdown", async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['year-end start', 'year-end stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'the second answer');
    expect(seen.order.filter((x) => x === 'year-end stop')).toHaveLength(1);
  });

  it('answers the shutdown, with a fixed line, when the recorder cannot be stopped', async () => {
    seen.throwOnStop = true;
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the year-end recorder could not be stopped cleanly');
    expect(seen.order).toEqual(['year-end start', 'year-end stop', 'ledger stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });

  it('stops the recorder, then the ledger, once, when init fails after both started', async () => {
    fakeLive.throwOnFeedListen = true;
    begin();
    attach();
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(seen.order).toEqual(['year-end start', 'year-end stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['year-end start', 'year-end stop', 'ledger stop']); // none stopped twice
  });

  it('builds none, in a simulated run, once a quit has begun', async () => {
    begin();
    init({ synthetic: true });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.options).toEqual([]);
  });
});

// The ledger's daily backup schedule (docs/ledger.md; step 6c): built once with the ledger (needing neither the storage nor the REST client), and stopped in the
// shutdown's synchronous step ahead of the ledger. The schedule is a stand-in (`ledger/ledger-backup.test.ts` covers the real one).
describe('the ledger backups in the core', () => {
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });

  interface Seen {
    options: Parameters<NonNullable<CoreDeps['startLedgerBackups']>>[0][];
    /** Events across the schedule and the ledger, in order. */
    order: string[];
    throwOnBuild: boolean;
    throwOnStart: boolean;
    throwOnStop: boolean;
  }
  let seen: Seen;
  let ledgerStub: LedgerServiceLike;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);

  beforeEach(() => {
    seen = { options: [], order: [], throwOnBuild: false, throwOnStart: false, throwOnStop: false };
    ledgerStub = {
      begin: () => undefined,
      record: () => undefined,
      isReady: () => true,
      pending: () => 0,
      addRecord: () => undefined as never,
      latestRecordTimeMs: () => undefined as never,
      fillSubaccounts: () => undefined as never,
      getRecordVersions: () => undefined as never,
      fillsSince: () => undefined as never,
      marketFills: () => undefined as never,
      backUpDaily: () => undefined as never,
      addAudit: async () => 'added' as const,
      addOrderStep: () => undefined as never,
      orderKeyFor: () => undefined as never,
      getOrder: () => undefined as never,
      commitOrder: () => undefined as never,
      openOrders: () => undefined as never,
      dayCost: () => undefined as never,
      latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
      stop: async () => {
        seen.order.push('ledger stop');
      },
    };
  });

  const backupsSeam: NonNullable<CoreDeps['startLedgerBackups']> = (opts) => {
    if (seen.throwOnBuild) throw new Error('C:\\secret\\backups is locked');
    seen.options.push(opts);
    return {
      start: () => {
        seen.order.push('backups start');
        if (seen.throwOnStart) throw new Error('C:\\secret\\backups is locked');
      },
      stop: () => {
        seen.order.push('backups stop');
        if (seen.throwOnStop) throw new Error('C:\\secret\\backups is locked');
      },
    };
  };

  /** The core with a storage, the ledger stand-in and the schedule stand-in. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, startLedger: () => ledgerStub, startLedgerBackups: backupsSeam, ...over });

  it('builds the schedule once, at a good init, with the ledger and a log, and starts it once', () => {
    begin();
    expect(seen.options).toEqual([]);
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.ledger).toBe(ledgerStub);
    expect(typeof seen.options[0]!.log).toBe('function');
    expect(seen.order).toEqual(['backups start']);
    init(); // a second init is ignored
    expect(seen.options).toHaveLength(1);
    expect(seen.order).toEqual(['backups start']);
  });

  it('builds it although the storage did not start (the catalog does not)', () => {
    start({ startLedger: () => ledgerStub, startLedgerBackups: backupsSeam });
    init();
    expect(seen.options).toHaveLength(1);
    expect(fakeCatalog.starts).toEqual([]);
    expect(seen.order).toEqual(['backups start']);
  });

  it('builds it although the REST client cannot be built', () => {
    fakeCatalog.throwOnRest = true;
    begin();
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.order).toEqual(['backups start']);
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual([]);
  });

  it('builds none when the ledger cannot be started', () => {
    begin({
      startLedger: () => {
        throw new Error('C:\\secret\\ledger.db is locked');
      },
    });
    init();
    expect(diagnostics()).toContain('ledger: could not be started');
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual([]);
  });

  it('builds none when init is refused', () => {
    begin();
    init({ environment: 'staging' });
    expect(seen.options).toEqual([]);
  });

  it("passes the schedule's `ledger: ` lines to main as they are, and gives any other the prefix", () => {
    begin();
    init();
    seen.options[0]!.log('ledger: the daily backup was made');
    seen.options[0]!.log('the daily backup was skipped');
    expect(diagnostics()).toEqual(expect.arrayContaining(['ledger: the daily backup was made', 'ledger: the daily backup was skipped']));
    expect(diagnostics()).not.toContain('ledger: ledger: the daily backup was made');
  });

  it('tells main one fixed line, and goes on, when the schedule cannot be built', () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics().filter((d) => d === 'ledger: the daily backup could not be started')).toHaveLength(1);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1); // the init went on to the catalog
    expect(fakeOrders.clients).toHaveLength(1);
  });

  it('starts the schedule only after the ledger has begun', () => {
    ledgerStub.begin = () => void seen.order.push('ledger begin');
    begin();
    init();
    expect(seen.order).toEqual(['ledger begin', 'backups start']);
  });

  it('keeps the ledger when the schedule cannot be built: it is not dropped, and the shutdown still stops it', async () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics()).not.toContain('ledger: could not be started');
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['ledger stop']);
  });

  it('says the same, stops the schedule and goes on, when it cannot start', () => {
    seen.throwOnStart = true;
    begin();
    init();
    expect(diagnostics().filter((d) => d === 'ledger: the daily backup could not be started')).toHaveLength(1);
    expect(seen.order).toEqual(['backups start', 'backups stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1);
  });

  it("stops the schedule once, synchronously, ahead of the ledger's stop, at shutdown", async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['backups start', 'backups stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'the second answer');
    expect(seen.order.filter((x) => x === 'backups stop')).toHaveLength(1);
  });

  it('answers the shutdown, with a fixed line, when the schedule cannot be stopped', async () => {
    seen.throwOnStop = true;
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the ledger backups could not be stopped cleanly');
    expect(seen.order).toEqual(['backups start', 'backups stop', 'ledger stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });

  it('stops the schedule, then the ledger, once, when init fails after both started', async () => {
    fakeLive.throwOnFeedListen = true;
    begin();
    attach(); // its channel is built again at init, with the hub, and that throws
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(seen.order).toEqual(['backups start', 'backups stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['backups start', 'backups stop', 'ledger stop']); // none stopped twice
  });

  it('stops the schedule with the ledger when the private feed cannot be listened to, and not again at shutdown', async () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(exit).not.toHaveBeenCalled();
    expect(seen.order).toEqual(['backups start', 'backups stop', 'ledger stop']); // stopped at once, not left to the shutdown
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['backups start', 'backups stop', 'ledger stop']);
  });

  it("stops the schedule alongside the reader and the recorder, ahead of the ledger's stop, at shutdown", async () => {
    const order = seen.order;
    begin({
      startAccountRecords: () => ({ start: () => void order.push('records start'), stop: () => void order.push('records stop') }),
      startYearEnd: () => ({ start: () => void order.push('year-end start'), stop: () => void order.push('year-end stop') }),
    });
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(order.indexOf('backups stop')).toBeGreaterThan(-1);
    expect(order.indexOf('backups stop')).toBeLessThan(order.indexOf('ledger stop'));
    expect(order.indexOf('records stop')).toBeLessThan(order.indexOf('ledger stop'));
    expect(order.indexOf('year-end stop')).toBeLessThan(order.indexOf('ledger stop'));
    expect(order.filter((x) => x === 'backups stop')).toHaveLength(1);
  });
});

// The order tracker (docs/order-entry.md; step 7b-i): built once with the ledger, hears the private feed's order updates through the fills' listener, and stops in
// the shutdown's synchronous step ahead of the ledger. The tracker is a stand-in (`ledger/order-tracker.test.ts` covers the real one).
describe('the order tracker in the core', () => {
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });

  interface Seen {
    options: Parameters<NonNullable<CoreDeps['startOrderTracker']>>[0][];
    /** Events across the tracker and the ledger, in order. */
    order: string[];
    heard: PrivateEvent[];
    records: unknown[];
    throwOnBuild: boolean;
    throwOnStop: boolean;
  }
  let seen: Seen;
  let ledgerStub: LedgerServiceLike;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);

  beforeEach(() => {
    seen = { options: [], order: [], heard: [], records: [], throwOnBuild: false, throwOnStop: false };
    ledgerStub = {
      begin: () => undefined,
      record: (r: unknown) => void seen.records.push(r),
      isReady: () => true,
      pending: () => 0,
      addRecord: () => undefined as never,
      latestRecordTimeMs: () => undefined as never,
      fillSubaccounts: () => undefined as never,
      getRecordVersions: () => undefined as never,
      fillsSince: () => undefined as never,
      marketFills: () => undefined as never,
      backUpDaily: () => undefined as never,
      addAudit: async () => 'added' as const,
      addOrderStep: () => undefined as never,
      orderKeyFor: () => undefined as never,
      getOrder: () => undefined as never,
      commitOrder: () => undefined as never,
      openOrders: () => undefined as never,
      dayCost: () => undefined as never,
      latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
      stop: async () => {
        seen.order.push('ledger stop');
      },
    } as unknown as LedgerServiceLike;
  });

  const trackerSeam: NonNullable<CoreDeps['startOrderTracker']> = (opts) => {
    if (seen.throwOnBuild) throw new Error('C:\\secret\\orders is locked');
    seen.options.push(opts);
    return {
      onPrivate: (e) => void seen.heard.push(e),
      record: () => undefined,
      pending: () => 0,
      holds: () => false,
      stop: () => {
        seen.order.push('tracker stop');
        if (seen.throwOnStop) throw new Error('C:\\secret\\orders is locked');
      },
    };
  };

  /** The core with a storage, the ledger stand-in and the tracker stand-in. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, startLedger: () => ledgerStub, startOrderTracker: trackerSeam, ...over });

  const ORDER_EVENT = { kind: 'order', order: { orderId: 'K-1', status: 'resting' } } as unknown as PrivateEvent;
  const FILL_EVENT = { kind: 'fill', fill: { tradeId: 'T-1' }, raw: '{"type":"fill"}' } as unknown as PrivateEvent;

  it('builds the tracker once, at a good init, with the ledger and a log', () => {
    begin();
    expect(seen.options).toEqual([]);
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.ledger).toBe(ledgerStub);
    expect(typeof seen.options[0]!.log).toBe('function');
    init(); // a second init is ignored
    expect(seen.options).toHaveLength(1);
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual([]);
  });

  it('builds the tracker when the core has a ledger but no storage', () => {
    begin({ storageWorkerPath: undefined, startStorage: undefined });
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.ledger).toBe(ledgerStub);
  });

  it('builds the tracker after the ledger is begun', () => {
    const steps: string[] = [];
    ledgerStub = { ...ledgerStub, begin: () => void steps.push('ledger begin') } as unknown as LedgerServiceLike;
    begin({
      startOrderTracker: (opts) => {
        steps.push('tracker build');
        return trackerSeam(opts);
      },
    });
    init();
    expect(steps).toEqual(['ledger begin', 'tracker build']);
  });

  it("passes the tracker's `ledger: ` lines to main as they are, and gives any other the prefix", () => {
    begin();
    init();
    seen.options[0]!.log('ledger: an order step was kept');
    seen.options[0]!.log('an order step was skipped');
    expect(diagnostics()).toEqual(expect.arrayContaining(['ledger: an order step was kept', 'ledger: an order step was skipped']));
    expect(diagnostics()).not.toContain('ledger: ledger: an order step was kept');
    expect(logs).not.toContain('ledger: an order step was kept'); // to main, not to the core's own log
  });

  it('gives an order event the private feed hears to the tracker', () => {
    begin();
    init();
    expect(fakeLive.privateListeners).toHaveLength(3); // the ledger's, then the order group keeper's, then the gateway's fill-time listener
    void fakeLive.privateListeners[0]!(ORDER_EVENT);
    expect(seen.heard).toEqual([ORDER_EVENT]);
    expect(seen.records).toEqual([]); // an order update is not a fill
  });

  it('does not give a fill to the tracker: the fill still reaches the ledger', () => {
    begin();
    init();
    void fakeLive.privateListeners[0]!(FILL_EVENT);
    expect(seen.heard).toEqual([]);
    expect(seen.records).toHaveLength(1);
    expect(seen.records[0]).toMatchObject({ source: 'feed', raw: '{"type":"fill"}' });
  });

  it('tells main one fixed line, and goes on, when the tracker cannot be built', () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics().filter((d) => d === 'ledger: the order tracker could not be started')).toHaveLength(1);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1); // the init went on to the catalog
    expect(fakeOrders.clients).toHaveLength(1);
    expect(diagnostics()).not.toContain('ledger: could not be started'); // the ledger is kept
    expect(seen.order).not.toContain('ledger stop'); // and not stopped: only the tracker failed
    void fakeLive.privateListeners[0]!(ORDER_EVENT); // an order event with no tracker is dropped quietly
    expect(seen.heard).toEqual([]);
  });

  it("stops the tracker once, synchronously, ahead of the ledger's stop, at shutdown", async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'the second answer');
    expect(seen.order.filter((x) => x === 'tracker stop')).toHaveLength(1);
  });

  it('answers the shutdown, with a fixed line, when the tracker cannot be stopped', async () => {
    seen.throwOnStop = true;
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the order tracker could not be stopped cleanly');
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });

  it('stops the tracker, then the ledger, once, when init fails after both started', async () => {
    fakeLive.throwOnFeedListen = true;
    begin();
    attach(); // its channel is built again at init, with the hub, and that throws
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']); // none stopped twice
  });

  it('stops the tracker with the ledger when the private feed cannot be listened to, and not again at shutdown', async () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(exit).not.toHaveBeenCalled();
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']); // stopped at once, not left to the shutdown
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']);
  });
});

// The order reconciler (docs/order-entry.md; step 7b-ii): built once the ledger, the order tracker, the order client and the REST client all exist, told by the
// tracker of a step for an order the store lacks, and stopped beside the tracker (ahead of it). The reconciler is a stand-in (`ledger/order-reconciler.test.ts`
// covers the real one). In a real run the order client is the last of the four to exist.
describe('the order reconciler in the core', () => {
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });
  const TRACKER = { onPrivate: () => undefined, record: () => undefined, pending: () => 0, holds: () => false, stop: () => undefined };

  interface Seen {
    options: Parameters<NonNullable<CoreDeps['startOrderReconciler']>>[0][];
    trackerOptions: Parameters<NonNullable<CoreDeps['startOrderTracker']>>[0][];
    /** Events across the tracker, the reconciler and the ledger, in order. */
    order: string[];
    lacked: OrderStepInput[];
    rechecks: string[];
    throwOnBuild: boolean;
    throwOnStart: boolean;
    throwOnStop: boolean;
    /** The private events the tracker stand-in was given, and the updates the reconciler stand-in was given (the objects as passed). */
    heard: unknown[];
    updates: unknown[];
    /** `'tracker onPrivate'` and `'reconciler onUpdate'`, in the order they were called. */
    calls: string[];
    throwOnHeard: boolean;
    throwOnUpdate: boolean;
  }
  let seen: Seen;
  let ledgerStub: LedgerServiceLike;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);
  const FIXED_LINE = 'ledger: the order check could not be started';

  beforeEach(() => {
    seen = {
      options: [],
      trackerOptions: [],
      order: [],
      lacked: [],
      rechecks: [],
      throwOnBuild: false,
      throwOnStart: false,
      throwOnStop: false,
      heard: [],
      updates: [],
      calls: [],
      throwOnHeard: false,
      throwOnUpdate: false,
    };
    ledgerStub = {
      begin: () => undefined,
      record: () => undefined,
      isReady: () => true,
      pending: () => 0,
      addRecord: () => undefined as never,
      latestRecordTimeMs: () => undefined as never,
      fillSubaccounts: () => undefined as never,
      getRecordVersions: () => undefined as never,
      fillsSince: () => undefined as never,
      marketFills: () => undefined as never,
      backUpDaily: () => undefined as never,
      addAudit: async () => 'added' as const,
      addOrderStep: () => undefined as never,
      orderKeyFor: () => undefined as never,
      getOrder: () => undefined as never,
      commitOrder: () => undefined as never,
      openOrders: () => undefined as never,
      dayCost: () => undefined as never,
      latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
      stop: async () => {
        seen.order.push('ledger stop');
      },
    };
  });

  const trackerSeam: NonNullable<CoreDeps['startOrderTracker']> = (opts) => {
    seen.trackerOptions.push(opts);
    return {
      ...TRACKER,
      onPrivate: (e) => {
        seen.calls.push('tracker onPrivate');
        seen.heard.push(e);
        if (seen.throwOnHeard) throw new Error('C:\\secret\\orders is locked');
      },
      stop: () => void seen.order.push('tracker stop'),
    };
  };

  const reconcilerSeam: NonNullable<CoreDeps['startOrderReconciler']> = (opts) => {
    if (seen.throwOnBuild) throw new Error('C:\\secret\\orders is locked');
    seen.options.push(opts);
    return {
      start: () => {
        seen.order.push('reconciler start');
        if (seen.throwOnStart) throw new Error('C:\\secret\\orders is locked');
      },
      stop: () => {
        seen.order.push('reconciler stop');
        if (seen.throwOnStop) throw new Error('C:\\secret\\orders is locked');
      },
      onLacked: (step) => void seen.lacked.push(step),
      onUpdate: (update) => {
        seen.calls.push('reconciler onUpdate');
        seen.updates.push(update);
        if (seen.throwOnUpdate) throw new Error('C:\\secret\\orders is locked');
      },
      recheck: () => void seen.rechecks.push('recheck'),
      ready: () => false,
    };
  };

  /** The core with a storage, the ledger stand-in, the tracker stand-in and the reconciler stand-in. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({
      storageWorkerPath: 'storage-worker.cjs',
      startStorage: fakeStorage,
      startLedger: () => ledgerStub,
      startOrderTracker: trackerSeam,
      startOrderReconciler: reconcilerSeam,
      ...over,
    });

  it('builds the reconciler once, at a good init, with the ledger, the tracker, the order client, a fee lookup and a log, and starts it once', () => {
    begin();
    expect(seen.options).toEqual([]);
    init();
    expect(seen.options).toHaveLength(1);
    const o = seen.options[0]!;
    expect(o.ledger).toBe(ledgerStub);
    expect(o.orders).toBe(ORDER_CLIENT);
    expect(o.steps).toMatchObject({ onPrivate: expect.any(Function), record: expect.any(Function), stop: expect.any(Function) });
    expect(typeof o.feeOf).toBe('function');
    expect(typeof o.log).toBe('function');
    expect(seen.order).toEqual(['reconciler start']);
    init(); // a second init is ignored
    expect(seen.options).toHaveLength(1);
    expect(seen.order).toEqual(['reconciler start']);
  });

  it('gives the reconciler the tracker the core built', () => {
    let built: unknown;
    begin({
      startOrderTracker: (opts) => {
        built = trackerSeam(opts);
        return built as never;
      },
    });
    init();
    expect(seen.options[0]!.steps).toBe(built);
  });

  it('builds it with no storage too (the ledger and the REST client exist, the catalog does not)', () => {
    begin({ storageWorkerPath: undefined, startStorage: undefined });
    init();
    expect(fakeCatalog.starts).toEqual([]);
    expect(seen.options).toHaveLength(1);
  });

  it("passes the reconciler's `ledger: ` lines to main as they are, and gives any other the prefix", () => {
    begin();
    init();
    seen.options[0]!.log('ledger: an order was added');
    seen.options[0]!.log('an order was skipped');
    expect(diagnostics()).toEqual(expect.arrayContaining(['ledger: an order was added', 'ledger: an order was skipped']));
    expect(diagnostics()).not.toContain('ledger: ledger: an order was added');
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(fakeOrders.clients).toHaveLength(1);
    expect(seen.options).toEqual([]);
  });

  it('builds none when the ledger could not be started', () => {
    begin({
      startLedger: () => {
        throw new Error('C:\\secret\\ledger.db is locked');
      },
    });
    init();
    expect(fakeOrders.clients).toHaveLength(1);
    expect(seen.options).toEqual([]);
    expect(diagnostics()).not.toContain(FIXED_LINE);
  });

  it('builds none when the tracker could not be built', () => {
    begin({
      startOrderTracker: () => {
        throw new Error('C:\\secret\\orders is locked');
      },
    });
    init();
    expect(diagnostics()).toContain('ledger: the order tracker could not be started');
    expect(seen.options).toEqual([]);
  });

  it('builds none without an order client', () => {
    fakeOrders.throwOnClient = true;
    begin();
    init();
    expect(fakeCatalog.starts).toHaveLength(1); // the REST client exists
    expect(seen.options).toEqual([]);
    expect(diagnostics()).not.toContain(FIXED_LINE);
  });

  it('builds none without the REST client', () => {
    fakeCatalog.throwOnRest = true;
    begin();
    init();
    expect(fakeOrders.clients).toHaveLength(1); // the order client exists
    expect(seen.options).toEqual([]);
  });

  it('builds none when the private feed could not be listened to (the ledger is stopped at once)', async () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']); // no reconciler to stop
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']);
  });

  it('builds none, and stops none, when init fails', async () => {
    fakeLive.throwOnFeedListen = true;
    begin();
    attach(); // its channel is built again at init, with the hub, and that throws
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(seen.options).toEqual([]);
    expect(seen.order).not.toContain('reconciler stop');
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.options).toEqual([]);
    expect(seen.order).not.toContain('reconciler stop');
  });

  describe('a step the store lacks', () => {
    const step = (orderId: string | undefined, orderKey = 'key-1'): OrderStepInput => ({ orderKey, kind: 'accepted', atMs: 1, orderId });

    it("is told to the reconciler, the whole step, by the tracker's onNotCommitted when it names an order", () => {
      begin();
      init();
      expect(typeof seen.trackerOptions[0]!.onNotCommitted).toBe('function');
      const first = step('K-1', 'key-1');
      const second = { ...step('K-2', 'key-2'), code: 'x' };
      seen.trackerOptions[0]!.onNotCommitted!(first);
      seen.trackerOptions[0]!.onNotCommitted!(second);
      expect(seen.lacked).toHaveLength(2);
      expect(seen.lacked[0]).toBe(first); // the step itself, not a copy or its ID
      expect(seen.lacked[1]).toBe(second);
    });

    it('is not told when the step names no order', () => {
      begin();
      init();
      seen.trackerOptions[0]!.onNotCommitted!({ orderKey: 'key-1', kind: 'refused', atMs: 1 });
      seen.trackerOptions[0]!.onNotCommitted!(step(undefined));
      expect(seen.lacked).toEqual([]);
    });

    it('is dropped quietly before the reconciler exists', () => {
      fakeOrders.throwOnClient = true; // no order client: no reconciler
      begin();
      init();
      expect(seen.options).toEqual([]);
      expect(() => seen.trackerOptions[0]!.onNotCommitted!(step('K-1'))).not.toThrow();
      expect(seen.lacked).toEqual([]);
    });
  });

  describe('a step the tracker dropped', () => {
    it("is told to the reconciler's recheck, once for each call, by the tracker's onDropped", () => {
      begin();
      init();
      expect(typeof seen.trackerOptions[0]!.onDropped).toBe('function');
      expect(seen.rechecks).toEqual([]); // nothing is rechecked by building the tracker or the reconciler
      seen.trackerOptions[0]!.onDropped!();
      expect(seen.rechecks).toHaveLength(1);
      seen.trackerOptions[0]!.onDropped!();
      seen.trackerOptions[0]!.onDropped!();
      expect(seen.rechecks).toHaveLength(3);
      expect(seen.lacked).toEqual([]);
    });

    it('does not start, stop or build anything else', () => {
      begin();
      init();
      seen.trackerOptions[0]!.onDropped!();
      expect(seen.options).toHaveLength(1);
      expect(seen.order).toEqual(['reconciler start']);
    });

    it('reaches the reconciler built after the tracker (the tracker was built first, with onDropped already in its options)', () => {
      begin();
      init();
      expect(seen.trackerOptions).toHaveLength(1);
      expect(seen.options).toHaveLength(1);
      const onDropped = seen.trackerOptions[0]!.onDropped!;
      onDropped();
      expect(seen.rechecks).toEqual(['recheck']);
    });

    it('is a quiet no-op before the reconciler exists (no order client)', () => {
      fakeOrders.throwOnClient = true;
      begin();
      init();
      expect(seen.options).toEqual([]);
      expect(typeof seen.trackerOptions[0]!.onDropped).toBe('function');
      expect(() => seen.trackerOptions[0]!.onDropped!()).not.toThrow();
      expect(seen.rechecks).toEqual([]);
      expect(exit).not.toHaveBeenCalled();
    });

    it('is a quiet no-op when the reconciler could not be built', () => {
      seen.throwOnBuild = true;
      begin();
      init();
      expect(() => seen.trackerOptions[0]!.onDropped!()).not.toThrow();
      expect(seen.rechecks).toEqual([]);
    });

    it('is a quiet no-op in a simulated run', () => {
      begin();
      init({ synthetic: true });
      expect(seen.options).toEqual([]);
      expect(seen.trackerOptions).toHaveLength(1);
      expect(() => seen.trackerOptions[0]!.onDropped?.()).not.toThrow();
      expect(seen.rechecks).toEqual([]);
    });
  });

  describe('the private feed', () => {
    const MISSED_WHY = 'unreadable';
    const emit = (e: unknown): void => void fakeLive.privateListeners[0]!(e as PrivateEvent);

    it('gives the reconciler a feedLive that follows the live module privateLive()', () => {
      begin();
      init();
      const o = seen.options[0]!;
      fakeLive.privateLiveNow = false;
      expect(o.feedLive()).toBe(false);
      fakeLive.privateLiveNow = true;
      expect(o.feedLive()).toBe(true);
      fakeLive.privateLiveNow = false;
      expect(o.feedLive()).toBe(false);
    });

    it('rechecks once at the start of the order stream', () => {
      begin();
      init();
      emit({ kind: 'stream-start', channel: 'user_orders' });
      expect(seen.rechecks).toHaveLength(1);
    });

    it('rechecks once for a missed message on the order stream', () => {
      begin();
      init();
      emit({ kind: 'missed', channel: 'user_orders', why: MISSED_WHY });
      expect(seen.rechecks).toHaveLength(1);
    });

    it('rechecks once for a missed message that names no channel', () => {
      begin();
      init();
      emit({ kind: 'missed', channel: undefined, why: MISSED_WHY });
      expect(seen.rechecks).toHaveLength(1);
    });

    it('does not recheck for other channels or other kinds', () => {
      begin();
      init();
      emit({ kind: 'stream-start', channel: 'fill' });
      emit({ kind: 'stream-start', channel: 'order_group_updates' });
      emit({ kind: 'missed', channel: 'fill', why: MISSED_WHY });
      emit({ kind: 'missed', channel: 'order_group_updates', why: MISSED_WHY });
      emit({ kind: 'fill', fill: { tradeId: 'T-1' }, raw: '{}' });
      emit({ kind: 'order', order: { orderId: 'K-1', status: 'resting' } });
      emit({ kind: 'group', update: {} });
      emit({ kind: 'state', state: 'live' });
      expect(seen.rechecks).toEqual([]);
    });

    it('drops the events quietly when there is no reconciler', () => {
      fakeOrders.throwOnClient = true; // no order client: no reconciler
      begin();
      init();
      expect(seen.options).toEqual([]);
      expect(() => {
        emit({ kind: 'stream-start', channel: 'user_orders' });
        emit({ kind: 'missed', channel: 'user_orders', why: MISSED_WHY });
        emit({ kind: 'missed', channel: undefined, why: MISSED_WHY });
      }).not.toThrow();
      expect(seen.rechecks).toEqual([]);
      expect(exit).not.toHaveBeenCalled();
    });

    describe('an order update (KaDesk\'s decision 28)', () => {
      const ORDER = { orderId: 'K-1', status: 'resting' };
      const ORDER_EVENT = { kind: 'order', order: ORDER };

      it('reaches the tracker first and then the reconciler, once each, the same event and the same order object', () => {
        begin();
        init();
        expect(fakeLive.privateListeners).toHaveLength(3); // the ledger's, then the order group keeper's, then the gateway's fill-time listener
        emit(ORDER_EVENT);
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate']);
        expect(seen.heard).toHaveLength(1);
        expect(seen.heard[0]).toBe(ORDER_EVENT);
        expect(seen.updates).toHaveLength(1);
        expect(seen.updates[0]).toBe(ORDER); // the event's `order`, not a copy and not the event
        expect(seen.rechecks).toEqual([]);
      });

      it('reaches the reconciler once for each order event, in the order they came', () => {
        begin();
        init();
        const second = { orderId: 'K-2', status: 'executed' };
        emit(ORDER_EVENT);
        emit({ kind: 'order', order: second });
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate', 'tracker onPrivate', 'reconciler onUpdate']);
        expect(seen.updates).toHaveLength(2);
        expect(seen.updates[0]).toBe(ORDER);
        expect(seen.updates[1]).toBe(second);
      });

      it('is not given a fill, a group update, a state change, a stream start or a missed message', () => {
        begin();
        init();
        emit({ kind: 'fill', fill: { tradeId: 'T-1' }, raw: '{}' });
        emit({ kind: 'group', update: {} });
        emit({ kind: 'state', state: 'live' });
        emit({ kind: 'stream-start', channel: 'user_orders' });
        emit({ kind: 'stream-start', channel: 'fill' });
        emit({ kind: 'missed', channel: 'user_orders', why: MISSED_WHY });
        emit({ kind: 'missed', channel: undefined, why: MISSED_WHY });
        expect(seen.updates).toEqual([]);
        expect(seen.calls).toEqual([]); // and none of them reaches the tracker either
        expect(seen.rechecks).toHaveLength(3); // the three that name the order stream (or none) are still rechecks
      });

      it('still reaches the tracker, and nothing throws, when there is no reconciler (no order client)', () => {
        fakeOrders.throwOnClient = true;
        begin();
        init();
        expect(seen.options).toEqual([]);
        expect(() => emit(ORDER_EVENT)).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate']);
        expect(seen.heard[0]).toBe(ORDER_EVENT);
        expect(seen.updates).toEqual([]);
        expect(exit).not.toHaveBeenCalled();
      });

      it('still reaches the tracker, and nothing throws, when the reconciler could not be built', () => {
        seen.throwOnBuild = true;
        begin();
        init();
        expect(diagnostics()).toContain(FIXED_LINE);
        expect(() => emit(ORDER_EVENT)).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate']);
        expect(seen.updates).toEqual([]);
      });

      it('still reaches the tracker, and nothing throws, in a simulated run (no reconciler)', () => {
        begin();
        init({ synthetic: true });
        expect(seen.options).toEqual([]);
        expect(fakeLive.privateListeners).toHaveLength(3); // the ledger's, then the order group keeper's, then the gateway's fill-time listener
        expect(() => emit(ORDER_EVENT)).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate']);
        expect(seen.updates).toEqual([]);
        expect(exit).not.toHaveBeenCalled();
      });

      // The listener hands the update to the tracker and then to the reconciler, each in its own try/catch: a throw from either is swallowed (nothing
      // is said, the next check reads the order) and doesn't keep the update from the other.
      it("swallows a throw from the reconciler's onUpdate (the tracker already had the update), and the next event reaches both", () => {
        begin();
        init();
        const before = diagnostics();
        seen.throwOnUpdate = true;
        expect(() => emit(ORDER_EVENT)).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate']);
        expect(seen.heard[0]).toBe(ORDER_EVENT);
        expect(seen.updates[0]).toBe(ORDER);
        expect(diagnostics()).toEqual(before); // nothing said, and not a failed registration
        expect(exit).not.toHaveBeenCalled();
        seen.throwOnUpdate = false;
        const second = { orderId: 'K-2', status: 'executed' };
        expect(() => emit({ kind: 'order', order: second })).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate', 'tracker onPrivate', 'reconciler onUpdate']);
        expect(seen.heard[1]).toEqual({ kind: 'order', order: second });
        expect(seen.updates[1]).toBe(second);
      });

      it("swallows a throw from the tracker's onPrivate, the reconciler still gets the update, and the next event reaches both", () => {
        begin();
        init();
        const before = diagnostics();
        seen.throwOnHeard = true;
        expect(() => emit(ORDER_EVENT)).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate']);
        expect(seen.heard[0]).toBe(ORDER_EVENT);
        expect(seen.updates).toHaveLength(1);
        expect(seen.updates[0]).toBe(ORDER);
        expect(diagnostics()).toEqual(before);
        expect(exit).not.toHaveBeenCalled();
        seen.throwOnHeard = false;
        const second = { orderId: 'K-2', status: 'executed' };
        expect(() => emit({ kind: 'order', order: second })).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate', 'tracker onPrivate', 'reconciler onUpdate']);
        expect(seen.updates[1]).toBe(second);
      });

      it('swallows a throw from both, and the next event still reaches both', () => {
        begin();
        init();
        seen.throwOnHeard = true;
        seen.throwOnUpdate = true;
        expect(() => emit(ORDER_EVENT)).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate']);
        seen.throwOnHeard = false;
        seen.throwOnUpdate = false;
        emit(ORDER_EVENT);
        expect(seen.calls).toHaveLength(4);
        expect(exit).not.toHaveBeenCalled();
      });
    });
  });

  it('builds none in a simulated run (the simulated Kalshi has no orders to read)', () => {
    begin();
    init({ synthetic: true });
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual([]);
    expect(diagnostics()).not.toContain(FIXED_LINE);
    expect(() => seen.trackerOptions[0]?.onNotCommitted?.({ orderKey: 'key-1', kind: 'accepted', atMs: 1, orderId: 'K-1' })).not.toThrow();
    expect(seen.lacked).toEqual([]);
  });

  it('builds none in a simulated run even when the simulated Kalshi arrives and both the order client and the REST client exist', async () => {
    const SIMULATED = { environment: 'production', fetch: vi.fn(async () => ({ sentinel: 'the simulated answer' })) } as unknown as SyntheticKalshi;
    fakeLive.simulatedRestImpl = async () => SIMULATED;
    begin();
    init({ synthetic: true });
    await until(() => fakeOrders.clients.length === 1 && fakeCatalog.restCalls.length === 1, 'the order client and the REST client');
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(seen.trackerOptions).toHaveLength(1); // the ledger and the tracker exist too
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual([]);
    expect(diagnostics()).not.toContain(FIXED_LINE);
  });

  describe('the fee lookup', () => {
    const MARKET = 'KXTEST-26JAN01-T50';
    const EVENT = 'KXTEST-26JAN01';
    const SERIES = 'KXTEST';

    /** A REST client that records what it is asked (`[method, argument]`) and answers like the order-fee tests' fake: the series' quadratic fee, no changes listed. */
    const recordingRest = (market: () => Promise<Record<string, unknown>> = async () => ({ event_ticker: EVENT })) => {
      const calls: [string, unknown][] = [];
      const client = {
        marketRaw: async (ticker: string) => {
          calls.push(['marketRaw', ticker]);
          return market();
        },
        eventWithMarkets: async (ticker: string) => {
          calls.push(['eventWithMarkets', ticker]);
          return parseEventWithMarkets({ event: { ...syntheticEvent({ event_ticker: ticker }), markets: [syntheticMarket()] } });
        },
        series: async (ticker: string) => {
          calls.push(['series', ticker]);
          return parseSeries(syntheticSeries({ ticker: SERIES, fee_type: 'quadratic', fee_multiplier: 0.07 }));
        },
        seriesFeeChanges: async () => Object.assign([], { skipped: 0 }),
        eventFeeChanges: () =>
          (async function* () {
            yield Object.assign([], { skipped: 0 });
          })(),
      };
      return { client, calls };
    };
    const withRest = (rest: ReturnType<typeof recordingRest>): void =>
      begin({ createKalshiRest: () => ({ client: rest.client as never, limiter: REST_LIMITER as never }) });

    it("asks the core's REST client about the ticker it was given, and answers the market's event and a fee", async () => {
      const rest = recordingRest();
      withRest(rest);
      init();
      const fee = await seen.options[0]!.feeOf(MARKET);
      expect(rest.calls[0]).toEqual(['marketRaw', MARKET]);
      expect(rest.calls).toContainEqual(['eventWithMarkets', EVENT]);
      expect(fee?.eventTicker).toBe(EVENT);
      expect(fee?.largestSince(Date.now())).toEqual(parseExactDecimal('0.07'));
    });

    it('asks about each ticker it is given', async () => {
      const rest = recordingRest();
      withRest(rest);
      init();
      await seen.options[0]!.feeOf('KXA-26JAN01-T1');
      await seen.options[0]!.feeOf('KXB-26JAN01-T2');
      expect(rest.calls.filter((c) => c[0] === 'marketRaw').map((c) => c[1])).toEqual(['KXA-26JAN01-T1', 'KXB-26JAN01-T2']);
    });

    it('answers nothing, and never throws, for a market with no event', async () => {
      const rest = recordingRest(async () => ({}));
      withRest(rest);
      init();
      await expect(seen.options[0]!.feeOf(MARKET)).resolves.toBeUndefined();
      expect(rest.calls).toEqual([['marketRaw', MARKET]]);
    });
  });

  it('gives the reconciler a feedLive that is false when the live module could not be started', () => {
    fakeLive.failStart = true;
    fakeLive.privateLiveNow = true; // never asked: there is no module
    begin();
    init();
    expect(seen.options).toHaveLength(1); // a real run does not depend on the live module
    expect(seen.options[0]!.feedLive()).toBe(false);
  });

  it("stops the reconciler once, synchronously, ahead of the tracker's and the ledger's stop, at shutdown", async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['reconciler start', 'reconciler stop', 'tracker stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'the second answer');
    expect(seen.order.filter((x) => x === 'reconciler stop')).toHaveLength(1);
  });

  it('answers the shutdown, with a fixed line, when the reconciler cannot be stopped, and still stops the tracker and the ledger', async () => {
    seen.throwOnStop = true;
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the order check could not be stopped cleanly');
    expect(seen.order).toEqual(['reconciler start', 'reconciler stop', 'tracker stop', 'ledger stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });

  it('tells main one fixed line, and goes on, when the reconciler cannot be built', async () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics().filter((d) => d === FIXED_LINE)).toHaveLength(1);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1); // the init went on to the catalog
    expect(fakeOrders.clients).toHaveLength(1);
    expect(seen.order).toEqual([]); // the tracker and the ledger are kept
    expect(() => seen.trackerOptions[0]!.onNotCommitted!({ orderKey: 'key-1', kind: 'accepted', atMs: 1, orderId: 'K-1' })).not.toThrow();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']);
  });

  it('tells main the fixed line, stops the built reconciler once and goes on, when its start() throws', async () => {
    seen.throwOnStart = true;
    begin();
    init();
    expect(seen.options).toHaveLength(1);
    expect(diagnostics().filter((d) => d === FIXED_LINE)).toHaveLength(1);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1);
    expect(seen.order).toEqual(['reconciler start', 'reconciler stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.options).toHaveLength(1); // not built again
    expect(seen.order).toEqual(['reconciler start', 'reconciler stop', 'tracker stop', 'ledger stop']); // and not stopped again
  });

  it('goes on, with a fixed line, when the reconciler fails to start and then to stop', async () => {
    seen.throwOnStart = true;
    seen.throwOnStop = true;
    begin();
    init();
    expect(diagnostics()).toContain(FIXED_LINE);
    expect(logs).toContain('the order check could not be stopped cleanly');
    expect(exit).not.toHaveBeenCalled();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['reconciler start', 'reconciler stop', 'tracker stop', 'ledger stop']);
  });
});

// The fill catch-up (step 10a-i, KaDesk's decision 48): built once, in a real run only, once the ledger and the order client exist (right before the reconciler's build),
// told to check again by the private feed's fill channel, and stopped beside the reconciler. The catch-up is a stand-in (`ledger/fill-catchup.test.ts` covers the real one).
describe('the fill catch-up in the core', () => {
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });
  const FIXED_LINE = 'ledger: the fill check could not be started';
  const MISSED_WHY = 'unreadable';

  interface Seen {
    options: Parameters<NonNullable<CoreDeps['startFillCatchUp']>>[0][];
    /** `'catchup start'`, `'catchup stop'`, `'reconciler start'`, `'reconciler stop'`, `'tracker stop'` and `'ledger stop'`, in order. */
    order: string[];
    catchUpRechecks: number;
    reconcilerRechecks: number;
    throwOnBuild: boolean;
    throwOnStart: boolean;
    throwOnStop: boolean;
    throwOnRecheck: boolean;
    reconcilerThrowOnRecheck: boolean;
  }
  let seen: Seen;
  let ledgerStub: LedgerServiceLike;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);

  beforeEach(() => {
    seen = {
      options: [],
      order: [],
      catchUpRechecks: 0,
      reconcilerRechecks: 0,
      throwOnBuild: false,
      throwOnStart: false,
      throwOnStop: false,
      throwOnRecheck: false,
      reconcilerThrowOnRecheck: false,
    };
    ledgerStub = {
      begin: () => undefined,
      record: () => undefined,
      isReady: () => true,
      pending: () => 0,
      earliestHeldMs: async () => undefined,
      fillMarkMs: async () => undefined,
      setFillMarkMs: async () => undefined,
      stop: async () => {
        seen.order.push('ledger stop');
      },
    } as unknown as LedgerServiceLike;
  });

  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({
      storageWorkerPath: 'storage-worker.cjs',
      startStorage: fakeStorage,
      startLedger: () => ledgerStub,
      startOrderTracker: () => ({ onPrivate: () => undefined, record: () => undefined, pending: () => 0, holds: () => false, stop: () => void seen.order.push('tracker stop') }),
      startOrderReconciler: () => ({
        start: () => void seen.order.push('reconciler start'),
        stop: () => void seen.order.push('reconciler stop'),
        onLacked: () => undefined,
        onUpdate: () => undefined,
        recheck: () => {
          seen.reconcilerRechecks += 1;
          if (seen.reconcilerThrowOnRecheck) throw new Error('C:\\secret\\orders is locked');
        },
        ready: () => false,
      }),
      startFillCatchUp: (opts) => {
        if (seen.throwOnBuild) throw new Error('C:\\secret\\fills is locked');
        seen.options.push(opts);
        return {
          start: () => {
            seen.order.push('catchup start');
            if (seen.throwOnStart) throw new Error('C:\\secret\\fills is locked');
          },
          recheck: () => {
            seen.catchUpRechecks += 1;
            if (seen.throwOnRecheck) throw new Error('C:\\secret\\fills is locked');
          },
          stop: () => {
            seen.order.push('catchup stop');
            if (seen.throwOnStop) throw new Error('C:\\secret\\fills is locked');
          },
          stats: () => CATCH_UP_STATS,
        };
      },
      ...over,
    });

  const emit = (e: unknown): void => void fakeLive.privateListeners[0]!(e as PrivateEvent);

  it('builds it once, at a good init, with the ledger, the order client as the fill reader and a log, and starts it once, ahead of the reconciler', () => {
    begin();
    expect(seen.options).toEqual([]);
    init();
    expect(seen.options).toHaveLength(1);
    const o = seen.options[0]!;
    expect(o.ledger).toBe(ledgerStub);
    expect(o.fills).toBe(ORDER_CLIENT); // the order client's own object, not a copy
    expect(typeof o.log).toBe('function');
    expect(seen.order).toEqual(['catchup start', 'reconciler start']);
    init(); // a second init is ignored
    expect(seen.options).toHaveLength(1);
    expect(seen.order).toEqual(['catchup start', 'reconciler start']);
  });

  it("passes the catch-up's `ledger: ` lines to main as they are, and gives any other the prefix", () => {
    begin();
    init();
    seen.options[0]!.log("ledger: Kalshi's fills are checked (3 read)");
    seen.options[0]!.log('a fill was skipped');
    expect(diagnostics()).toEqual(expect.arrayContaining(["ledger: Kalshi's fills are checked (3 read)", 'ledger: a fill was skipped']));
  });

  it('builds it with no storage too (the ledger and the order client exist)', () => {
    begin({ storageWorkerPath: undefined, startStorage: undefined });
    init();
    expect(seen.options).toHaveLength(1);
  });

  it('builds none in a simulated run, even when the simulated Kalshi arrives and the order client and the REST client are built', async () => {
    const SIMULATED = { environment: 'production', fetch: vi.fn(async () => ({ sentinel: 'the simulated answer' })) } as unknown as SyntheticKalshi;
    fakeLive.simulatedRestImpl = async () => SIMULATED;
    begin();
    init({ synthetic: true });
    await until(() => fakeOrders.clients.length === 1 && fakeCatalog.restCalls.length === 1, 'the order client and the REST client');
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(fakeOrders.clients).toHaveLength(1); // the order client exists, so only the simulated-run guard keeps the catch-up from being built
    expect(seen.options).toEqual([]);
    expect(seen.order).not.toContain('catchup start');
    emit({ kind: 'stream-start', channel: 'fill' });
    expect(seen.catchUpRechecks).toBe(0);
  });

  describe("the catch-up's Kalshi clock (`kalshiNow`)", () => {
    const T0 = Date.UTC(2026, 10, 19, 12, 0, 0, 0);
    const REAL_URL = 'https://external-api.kalshi.com/trade-api/v2/x';
    const GET = { method: 'GET', headers: {}, redirect: 'error' } as never;
    let realFetch: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] }); // before the core starts: its clock reads `Date.now` when it is made
      vi.setSystemTime(T0);
      realFetch = vi.spyOn(globalThis, 'fetch');
    });
    afterEach(() => {
      realFetch.mockRestore();
      vi.useRealTimers();
    });

    it("is undefined before the offset is measured, then the PC's time plus the offset", async () => {
      begin();
      init();
      const kalshiNow = seen.options[0]!.kalshiNow;
      expect(typeof kalshiNow).toBe('function');
      expect(kalshiNow!()).toBeUndefined();
      realFetch.mockResolvedValue(new Response('{}', { headers: { date: new Date(T0 + 3_000).toUTCString() } }));
      await (fakeOrders.clients[0]!.fetch as unknown as (url: string, init: never) => Promise<unknown>)(REAL_URL, GET); // Kalshi 3 s ahead: the offset is 3.5 s
      expect(kalshiNow!()).toBe(T0 + 3_500);
      vi.setSystemTime(T0 + 1_000); // the PC's time moves on, and so does Kalshi's
      expect(kalshiNow!()).toBe(T0 + 4_500);
    });
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(fakeOrders.clients).toHaveLength(1);
    expect(seen.options).toEqual([]);
  });

  it('builds none without an order client', () => {
    fakeOrders.throwOnClient = true;
    begin();
    init();
    expect(seen.options).toEqual([]);
    expect(diagnostics()).not.toContain(FIXED_LINE);
  });

  it('builds none when the private feed could not be listened to (the ledger is dropped), and stops none', async () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(seen.options).toEqual([]);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).not.toContain('catchup stop');
  });

  it('builds none, and stops none, when init fails', async () => {
    fakeLive.throwOnFeedListen = true;
    begin();
    attach(); // its channel is built again at init, with the hub, and that throws
    init();
    expect(exit).toHaveBeenCalledWith(1);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.options).toEqual([]);
    expect(seen.order).not.toContain('catchup stop');
  });

  describe('the private feed', () => {
    it('rechecks once at the start of the fill channel, and the reconciler is not asked', () => {
      begin();
      init();
      emit({ kind: 'stream-start', channel: 'fill' });
      expect(seen.catchUpRechecks).toBe(1);
      expect(seen.reconcilerRechecks).toBe(0);
    });

    it('rechecks once for a missed message on the fill channel, and the reconciler is not asked', () => {
      begin();
      init();
      emit({ kind: 'missed', channel: 'fill', why: MISSED_WHY });
      expect(seen.catchUpRechecks).toBe(1);
      expect(seen.reconcilerRechecks).toBe(0);
    });

    it('rechecks once for a missed message that names no channel, and the reconciler is asked too', () => {
      begin();
      init();
      emit({ kind: 'missed', channel: undefined, why: MISSED_WHY });
      expect(seen.catchUpRechecks).toBe(1);
      expect(seen.reconcilerRechecks).toBe(1);
    });

    it("still rechecks the catch-up for a channel-less missed message when the reconciler's recheck throws (the catch-up is asked first)", () => {
      begin();
      init();
      seen.reconcilerThrowOnRecheck = true;
      expect(() => emit({ kind: 'missed', channel: undefined, why: MISSED_WHY })).toThrow(); // the reconciler never throws in a real run: its recheck is not guarded here, as before
      expect(seen.reconcilerRechecks).toBe(1);
      expect(seen.catchUpRechecks).toBe(1);
    });

    it("does not recheck for the order stream, and the reconciler still gets its own", () => {
      begin();
      init();
      emit({ kind: 'stream-start', channel: 'user_orders' });
      emit({ kind: 'missed', channel: 'user_orders', why: MISSED_WHY });
      expect(seen.catchUpRechecks).toBe(0);
      expect(seen.reconcilerRechecks).toBe(2);
    });

    it('does not recheck for the group channel or other kinds of event', () => {
      begin();
      init();
      emit({ kind: 'stream-start', channel: 'order_group_updates' });
      emit({ kind: 'missed', channel: 'order_group_updates', why: MISSED_WHY });
      emit({ kind: 'fill', fill: { tradeId: 'T-1' }, raw: '{}' });
      emit({ kind: 'order', order: { orderId: 'K-1', status: 'resting' } });
      emit({ kind: 'group', update: {} });
      emit({ kind: 'state', state: 'live' });
      expect(seen.catchUpRechecks).toBe(0);
    });

    it('drops the events quietly when there is no catch-up (no order client)', () => {
      fakeOrders.throwOnClient = true;
      begin();
      init();
      expect(() => {
        emit({ kind: 'stream-start', channel: 'fill' });
        emit({ kind: 'missed', channel: 'fill', why: MISSED_WHY });
      }).not.toThrow();
      expect(seen.catchUpRechecks).toBe(0);
      expect(exit).not.toHaveBeenCalled();
    });

    it('swallows a throw from its recheck, and the next event still reaches it', () => {
      begin();
      init();
      const before = diagnostics();
      seen.throwOnRecheck = true;
      expect(() => emit({ kind: 'stream-start', channel: 'fill' })).not.toThrow();
      expect(seen.catchUpRechecks).toBe(1);
      expect(diagnostics()).toEqual(before);
      expect(exit).not.toHaveBeenCalled();
      seen.throwOnRecheck = false;
      emit({ kind: 'missed', channel: 'fill', why: MISSED_WHY });
      expect(seen.catchUpRechecks).toBe(2);
    });
  });

  it('stops it once at shutdown, in the synchronous step beside the reconciler (ahead of it and the tracker and the ledger)', async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['catchup start', 'reconciler start', 'catchup stop', 'reconciler stop', 'tracker stop', 'ledger stop']);
  });

  it('builds none after the shutdown began, and does not stop twice', async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    control.deliver({ type: 'shutdown' });
    expect(seen.order.filter((s) => s === 'catchup stop')).toHaveLength(1);
    expect(seen.options).toHaveLength(1);
  });

  it('says one fixed line, builds the reconciler anyway and goes on when the build throws (and does not try again)', async () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics().filter((d) => d === FIXED_LINE)).toHaveLength(1); // the build is tried once, whichever of the two build points reaches it
    expect(diagnostics().join('\n')).not.toContain('secret');
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual(['reconciler start']);
    expect(exit).not.toHaveBeenCalled();
    expect(() => emit({ kind: 'stream-start', channel: 'fill' })).not.toThrow();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['reconciler start', 'reconciler stop', 'tracker stop', 'ledger stop']);
  });

  it('says the fixed line, stops it and goes on when its start throws; a stop that throws is logged and the shutdown goes on', async () => {
    seen.throwOnStart = true;
    seen.throwOnStop = true;
    begin();
    init();
    expect(diagnostics()).toContain(FIXED_LINE);
    expect(logs).toContain('the fill check could not be stopped cleanly');
    expect(exit).not.toHaveBeenCalled();
    expect(seen.order).toEqual(['catchup start', 'catchup stop', 'reconciler start']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order.filter((s) => s === 'catchup stop')).toHaveLength(1);
  });
});

// The order gateway (step 9a, KaDesk's decision 34): built once at the end of `startReconciler` and stopped first in the shutdown's synchronous step.
// The gateway is a stand-in here: `gateway/` has its own tests.
describe('the order gateway (step 9a)', () => {
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });
  const SIM = { environment: 'production', fetch: vi.fn(async () => ({ sentinel: 'the simulated answer' })) } as unknown as SyntheticKalshi;
  const COMMITTED = { sentinel: 'the committed order' };
  const BUILD_FAILED = 'gateway: the order gateway could not be started';

  /** Events across the stand-ins, in order. */
  let order: string[];
  let reconcilerReady: boolean;
  let ledgerStub: LedgerServiceLike;
  /** What the ledger stand-in's `isReady` answers (default: ready), and the log the core gave the ledger (it says `ledger: ready` through it). */
  let ledgerReady: boolean;
  let ledgerSays: ((line: string) => void) | undefined;
  let getOrderCalls: string[];
  /** The tracker and the keeper the core built (the objects as passed on). */
  let trackerBuilt: unknown;
  let keeperBuilt: unknown;
  const lines = (prefix: string): string[] => control.posted.flatMap((m) => (m.type === 'diagnostic' && m.detail.startsWith(prefix) ? [m.detail] : []));
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);

  beforeEach(() => {
    order = [];
    reconcilerReady = false;
    ledgerReady = true;
    ledgerSays = undefined;
    getOrderCalls = [];
    trackerBuilt = undefined;
    keeperBuilt = undefined;
    fakeGateway.onStop = () => void order.push('gateway stop');
    ledgerStub = {
      begin: () => undefined,
      record: () => undefined,
      isReady: () => ledgerReady,
      pending: () => 0,
      addRecord: () => undefined as never,
      latestRecordTimeMs: () => undefined as never,
      fillSubaccounts: () => undefined as never,
      getRecordVersions: () => undefined as never,
      fillsSince: () => undefined as never,
      marketFills: () => undefined as never,
      backUpDaily: () => undefined as never,
      addAudit: async () => 'added' as const,
      addOrderStep: () => undefined as never,
      orderKeyFor: () => undefined as never,
      getOrder: ((key: string) => {
        getOrderCalls.push(key);
        return Promise.resolve(COMMITTED);
      }) as never,
      commitOrder: () => undefined as never,
      openOrders: () => undefined as never,
      dayCost: () => undefined as never,
      latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
      stop: async () => {
        order.push('ledger stop');
      },
    };
  });

  /** The core with a storage, the ledger stand-in, the tracker, the reconciler and the keeper recorded in `order`, and the gateway stand-in. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({
      storageWorkerPath: 'storage-worker.cjs',
      startStorage: fakeStorage,
      startLedger: (o) => {
        ledgerSays = o.log;
        return ledgerStub;
      },
      startOrderTracker: () => {
        const tracker = { onPrivate: () => undefined, record: () => undefined, pending: () => 0, holds: () => false, stop: () => void order.push('tracker stop') };
        trackerBuilt = tracker;
        return tracker;
      },
      startOrderReconciler: () => ({
        start: () => void order.push('reconciler start'),
        stop: () => void order.push('reconciler stop'),
        onLacked: () => undefined,
        onUpdate: () => undefined,
        recheck: () => undefined,
        ready: () => reconcilerReady,
      }),
      createGroupKeepers: (o) => {
        keeperBuilt = fakeKeeper.create(o);
        return keeperBuilt as never;
      },
      createGateway: (o) => {
        order.push('gateway build');
        return fakeGateway.create(o);
      },
      ...over,
    });

  describe('building it', () => {
    it('builds it once, right after the reconciler, and a second init is ignored', () => {
      begin();
      expect(fakeGateway.builds).toEqual([]); // not before init
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(order).toEqual(['reconciler start', 'gateway build']);
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(order).toEqual(['reconciler start', 'gateway build']);
    });

    it("gives it the run's environment, a real run, the order client, the keeper, the ledger and the tracker", () => {
      begin();
      init({ environment: 'production' });
      const o = fakeGateway.builds[0]!;
      expect(o.environment).toBe('production');
      expect(o.synthetic).toBe(false);
      expect(o.orders).toBe(ORDER_CLIENT);
      expect(o.groups.orderGroupId(2)).toBeUndefined();
      expect(o.groups.hasGroup?.()).toBe(false); // the stand-in keepers hold no group
      expect(o.ledger).toBe(ledgerStub);
      expect(o.steps).toBe(trackerBuilt);
      expect(typeof o.market).toBe('function');
      expect(typeof o.feeOf).toBe('function');
      expect(typeof o.log).toBe('function');
    });

    it("gives it the run's environment", () => {
      begin();
      init();
      expect(fakeGateway.builds[0]!.environment).toBe('production');
    });

    // The gateway's view of the keepers (Kenning's decision 39): one slot per exchange index, a trip on any of them refuses all.
    describe('the keepers behind its groups (Kenning\'s decision 39)', () => {
      interface Slots {
        calls: string[];
        ids: Record<number, string>;
        held: string[];
        tripped: boolean | 'throws';
        heldThrows: boolean;
      }
      const slotsFor = (over: Partial<Slots> = {}): Slots => ({ calls: [], ids: { 0: 'G0', 2: 'G2', 3: 'G3' }, held: ['G0', 'G2', 'G3'], tripped: false, heldThrows: false, ...over });
      const beginWith = (s: Slots): NonNullable<typeof fakeGateway.builds[0]>['groups'] => {
        begin({
          createGroupKeepers: () =>
            ({
              orderGroupId: (i: number) => {
                s.calls.push(`orderGroupId ${i}`);
                return s.ids[i];
              },
              orderGroupIds: () => {
                if (s.heldThrows) throw new Error('held failed');
                return s.held;
              },
              isTripped: () => {
                if (s.tripped === 'throws') throw new Error('trip read failed');
                return s.tripped;
              },
              onUpdate: () => undefined,
              onSaved: () => undefined,
              onOrderRefused: (g: string, c: string) => void s.calls.push(`onOrderRefused ${g} ${c}`),
              keysChanged: () => undefined,
              capsChanged: () => undefined,
              stop: () => undefined,
            }) as never,
        });
        init();
        return fakeGateway.builds[0]!.groups;
      };

      it('asks the keepers for the index it is given and returns their ID', () => {
        const s = slotsFor();
        const groups = beginWith(s);
        expect(groups.orderGroupId(3)).toBe('G3');
        expect(groups.orderGroupId(0)).toBe('G0');
        expect(groups.orderGroupId(5)).toBeUndefined(); // an index with no group
        expect(s.calls).toEqual(['orderGroupId 3', 'orderGroupId 0', 'orderGroupId 5']);
      });

      it('hands out no group while the keepers say a group is tripped, and none when they cannot say', () => {
        const s = slotsFor({ tripped: true });
        const groups = beginWith(s);
        expect(groups.orderGroupId(3)).toBeUndefined();
        expect(s.calls).toEqual([]);
        s.tripped = 'throws';
        expect(groups.orderGroupId(3)).toBeUndefined();
        s.tripped = false;
        expect(groups.orderGroupId(3)).toBe('G3');
      });

      it("a trip on index 2 leaves an index-0 order's group undefined", () => {
        const s = slotsFor();
        const groups = beginWith(s);
        expect(groups.orderGroupId(0)).toBe('G0');
        s.tripped = true; // index 2's group trips: the keepers' `isTripped` covers every slot
        expect(groups.orderGroupId(0)).toBeUndefined();
        expect(groups.orderGroupId(2)).toBeUndefined();
        expect(groups.orderGroupId(3)).toBeUndefined();
      });

      it('has a group when the keepers hold any, none when they hold none, and not when they throw', () => {
        const s = slotsFor();
        const groups = beginWith(s);
        expect(groups.hasGroup?.()).toBe(true);
        s.held = [];
        expect(groups.hasGroup?.()).toBe(false);
        s.heldThrows = true;
        let answer: unknown;
        try {
          answer = groups.hasGroup?.();
        } catch {
          answer = 'threw';
        }
        expect(answer).not.toBe(true);
      });

      it("passes the keepers' trip through, true and false", () => {
        const s = slotsFor();
        const groups = beginWith(s);
        expect(groups.isTripped?.()).toBe(false);
        s.tripped = true;
        expect(groups.isTripped?.()).toBe(true);
      });

      it('passes a refusal on to the keepers once, with its group and code', () => {
        const s = slotsFor();
        const groups = beginWith(s);
        groups.onOrderRefused('g', 'code');
        expect(s.calls).toEqual(['onOrderRefused g code']);
      });
    });

    // Step 12b (KaDesk's decisions 54 point 2, 56 point 2, 57): every consumer asks the one holder of the trading account, at use time.
    describe('the trading account (step 12b)', () => {
      const consumers = (): { name: string; account: () => number | undefined }[] => [
        { name: 'the gateway', account: fakeGateway.builds[0]!.account },
        { name: 'the never-flip guard', account: fakeFlip.builds[0]!.account },
        { name: 'the one-action Close', account: fakeOneClose.builds[0]!.account },
        { name: 'the ticket service', account: fakeTicket.builds[0]!.account },
      ];

      it('gives the gateway, the guard, the Close and the ticket service the account keys\' account, asked at each use', () => {
        begin();
        init();
        // Before the first keys message: no account (fail closed), for each.
        for (const c of consumers()) expect(c.account(), c.name).toBeUndefined();
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: 7 });
        for (const c of consumers()) expect(c.account(), c.name).toBe(7);
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: 63 });
        for (const c of consumers()) expect(c.account(), c.name).toBe(63);
        // The same functions follow a later message: they are not read once at build.
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: 64 });
        for (const c of consumers()) expect(c.account(), c.name).toBeUndefined();
      });

      it('is the primary account (0) when the keys message names no subaccount, for each; and the subaccount when it does (KaDesk\'s decision 59)', () => {
        begin();
        init();
        control.deliver({ type: 'keys', read: null, trading: null });
        for (const c of consumers()) expect(c.account(), c.name).toBe(0);
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: null });
        for (const c of consumers()) expect(c.account(), c.name).toBe(0);
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: 3 });
        for (const c of consumers()) expect(c.account(), c.name).toBe(3);
      });

      it.each([0, 64, 1.5, '1', NaN])('a subaccount of %s in the message gives each of them no account (and says so with the fixed line)', (bad) => {
        begin();
        init();
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: bad });
        for (const c of consumers()) expect(c.account(), c.name).toBeUndefined();
        expect(lines('keys:')).toEqual(['keys: the subaccount from main is not a number from 1 to 63; no order or order group is made until main sends a good one']);
      });

      it('ignores a subaccount in a message before init, as it does the keys', () => {
        begin();
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: 7 });
        init();
        for (const c of consumers()) expect(c.account(), c.name).toBeUndefined();
      });
    });

    // The replay tests' seam (step 10c-i): the order keys the gateway draws.
    it('gives it the `newOrderKey` the core was given, as it is', () => {
      const newOrderKey = (): string => 'KEY-A';
      begin({ newOrderKey });
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeGateway.builds[0]!.newOrderKey).toBe(newOrderKey);
    });

    it('gives it no `newOrderKey` when the core was given none, so the gateway draws its own', () => {
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect('newOrderKey' in fakeGateway.builds[0]!).toBe(false);
    });

    // The lookup (step 9d-i, KaDesk's decision 45): asked once, at the later of the gateway's build and the ledger's being ready.
    it('asks it to look up the open orders once, at the build when the ledger was ready first, and a second init does not ask again', () => {
      begin();
      expect(fakeGateway.lookUpOpens).toBe(0); // not before init
      init();
      expect(fakeGateway.lookUpOpens).toBe(1);
      init();
      expect(fakeGateway.lookUpOpens).toBe(1);
    });

    it('asks for the lookup after the build, not before (the ledger ready first)', () => {
      fakeGateway.lookUpOpenImpl = async () => void order.push('look up open');
      begin();
      init();
      expect(order).toEqual(['reconciler start', 'gateway build', 'look up open']);
    });

    it('does not ask for the lookup at the build while the ledger is not ready, and asks when the ledger says it is ready', () => {
      fakeGateway.lookUpOpenImpl = async () => void order.push('look up open');
      ledgerReady = false;
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeGateway.lookUpOpens).toBe(0);
      ledgerReady = true;
      ledgerSays!('ledger: ready');
      expect(fakeGateway.lookUpOpens).toBe(1);
      expect(order).toEqual(['reconciler start', 'gateway build', 'look up open']);
    });

    it('asks only once when the ledger says ready more than once', () => {
      ledgerReady = false;
      begin();
      init();
      ledgerReady = true;
      ledgerSays!('ledger: ready');
      ledgerSays!('ledger: ready again');
      ledgerSays!('ledger: ready');
      expect(fakeGateway.lookUpOpens).toBe(1);
    });

    it('asks only once when the ledger was ready at the build and says ready afterwards', () => {
      begin();
      init();
      expect(fakeGateway.lookUpOpens).toBe(1);
      ledgerSays!('ledger: ready again');
      expect(fakeGateway.lookUpOpens).toBe(1);
    });

    it('does not ask on other ledger lines, or on a ready line while the ledger answers not ready', () => {
      ledgerReady = false;
      begin();
      init();
      ledgerSays!('ledger: could not start (the worker stopped); trying again');
      ledgerReady = true;
      ledgerSays!('worker started');
      expect(fakeGateway.lookUpOpens).toBe(0);
      ledgerReady = false;
      ledgerSays!('ledger: ready');
      expect(fakeGateway.lookUpOpens).toBe(0);
    });

    it('does not ask when the ledger says ready before the gateway exists and no gateway is ever built', () => {
      fakeGateway.throwOnBuild = true;
      ledgerReady = false;
      begin();
      init();
      ledgerReady = true;
      ledgerSays!('ledger: ready');
      expect(fakeGateway.lookUpOpens).toBe(0);
    });

    it('does not ask when the ledger becomes ready after the shutdown began', () => {
      ledgerReady = false;
      begin();
      init();
      control.deliver({ type: 'shutdown' });
      ledgerReady = true;
      ledgerSays!('ledger: ready');
      expect(fakeGateway.lookUpOpens).toBe(0);
    });

    it('says the one fixed line when the lookup, asked for at the ledger ready, rejects or throws', async () => {
      fakeGateway.lookUpOpenImpl = () => Promise.reject(new Error('ZZSECRET lookup text'));
      ledgerReady = false;
      begin();
      init();
      expect(diagnostics()).not.toContain('gateway: the order lookup could not be started');
      ledgerReady = true;
      ledgerSays!('ledger: ready');
      await until(() => diagnostics().includes('gateway: the order lookup could not be started'), 'the fixed line');
      expect(diagnostics().filter((d) => d === 'gateway: the order lookup could not be started')).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });

    it('says the one fixed line when the lookup throws on being called at the ledger ready', () => {
      fakeGateway.lookUpOpenImpl = () => {
        throw new Error('ZZSECRET lookup text');
      };
      ledgerReady = false;
      begin();
      init();
      ledgerReady = true;
      expect(() => ledgerSays!('ledger: ready')).not.toThrow();
      expect(diagnostics().filter((d) => d === 'gateway: the order lookup could not be started')).toHaveLength(1);
      expect(fakeGateway.builds).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });

    it('does not ask for the lookup when no gateway is built (a build that throws)', () => {
      fakeGateway.throwOnBuild = true;
      begin();
      init();
      expect(fakeGateway.lookUpOpens).toBe(0);
    });

    it('says one fixed line when the lookup rejects, keeps the gateway, and nothing escapes', async () => {
      fakeGateway.lookUpOpenImpl = () => Promise.reject(new Error('ZZSECRET lookup text'));
      begin();
      init();
      await until(() => diagnostics().includes('gateway: the order lookup could not be started'), 'the fixed line');
      expect(diagnostics().filter((d) => d === 'gateway: the order lookup could not be started')).toHaveLength(1);
      expect(diagnostics()).not.toContain(BUILD_FAILED);
      expect(fakeGateway.builds).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });

    it('says the same line when the lookup throws on being called, keeps the gateway, and nothing escapes', () => {
      fakeGateway.lookUpOpenImpl = () => {
        throw new Error('ZZSECRET lookup text');
      };
      begin();
      expect(() => init()).not.toThrow();
      expect(diagnostics().filter((d) => d === 'gateway: the order lookup could not be started')).toHaveLength(1);
      expect(diagnostics()).not.toContain(BUILD_FAILED);
      expect(fakeGateway.builds).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });

    it('says nothing when the lookup is asked for and answers', async () => {
      begin();
      init();
      await new Promise((r) => setTimeout(r, 20));
      expect(diagnostics().filter((d) => d.startsWith('gateway: the order lookup'))).toEqual([]);
    });

    it("gives it the latch's read-only view, read at each call (latched when the core started latched)", () => {
      begin();
      init({ latched: true });
      const latch = fakeGateway.builds[0]!.latch;
      expect(Object.keys(latch).sort()).toEqual(['isLatched', 'onChange']);
      expect(latch.isLatched()).toBe(true);
      control.deliver({ type: 'latch', latched: false });
      expect(latch.isLatched()).toBe(false);
      control.deliver({ type: 'latch', latched: true });
      expect(latch.isLatched()).toBe(true);
    });

    it('gives it an `audit` option that writes each row to the ledger as it is, in order', async () => {
      const rows: unknown[] = [];
      ledgerStub.addAudit = async (row) => {
        rows.push(row);
        return 'added' as const;
      };
      begin();
      init();
      const audit = fakeGateway.builds[0]!.audit;
      expect(typeof audit).toBe('function');
      audit!({ atMs: 11, source: 'core', kind: 'intent', orderKey: 'k1', ticker: 'KXTEST-1', outcome: 'placed' });
      audit!({ atMs: 12, source: 'core', kind: 'cancel', orderKey: 'k1', ticker: 'KXTEST-1', outcome: 'canceled', code: 'ok' });
      await until(() => rows.length === 2, 'both rows');
      expect(rows).toEqual([
        { atMs: 11, source: 'core', kind: 'intent', orderKey: 'k1', ticker: 'KXTEST-1', outcome: 'placed' },
        { atMs: 12, source: 'core', kind: 'cancel', orderKey: 'k1', ticker: 'KXTEST-1', outcome: 'canceled', code: 'ok' },
      ]);
    });

    describe('its trading lock (`tradingLocked`, step 9c-iii)', () => {
      const lockLines = (): string[] => lines('trading lock');
      const LOCKED = 'trading lock: locked';
      const UNLOCKED = 'trading lock: unlocked';
      const NOT_BOOLEAN = 'trading lock refused: the value is not a boolean, so trading is locked';

      it('is locked before main has sent any trading-lock message, and says nothing', () => {
        begin();
        init();
        expect(fakeGateway.builds[0]!.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([]);
      });

      it('follows a trading-lock message, both ways, read at each call, and says each', () => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'trading-lock', locked: false });
        expect(o.tradingLocked()).toBe(false);
        control.deliver({ type: 'trading-lock', locked: true });
        expect(o.tradingLocked()).toBe(true);
        control.deliver({ type: 'trading-lock', locked: false });
        expect(o.tradingLocked()).toBe(false);
        expect(lockLines()).toEqual([UNLOCKED, LOCKED, UNLOCKED]);
      });

      it('says each lock it applies, a repeated one included', () => {
        begin();
        init();
        control.deliver({ type: 'trading-lock', locked: true });
        control.deliver({ type: 'trading-lock', locked: true });
        expect(fakeGateway.builds[0]!.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([LOCKED, LOCKED]);
      });

      it.each([
        ['text', 'false'],
        ['a number', 0],
        ['null', null],
        ['missing', undefined],
        ['an object', { a: 1 }],
      ])('a value that is %s locks, from an unlocked state, and says so', (_name, bad) => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'trading-lock', locked: false });
        expect(o.tradingLocked()).toBe(false);
        control.deliver({ type: 'trading-lock', locked: bad });
        expect(o.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([UNLOCKED, NOT_BOOLEAN]);
      });

      it('stays locked on a bad value, and a good false unlocks only after', () => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'trading-lock', locked: 'false' });
        expect(o.tradingLocked()).toBe(true);
        control.deliver({ type: 'trading-lock', locked: false });
        expect(o.tradingLocked()).toBe(false);
        expect(lockLines()).toEqual([NOT_BOOLEAN, UNLOCKED]);
      });

      it('a false before init does not unlock: the gateway is built locked, and nothing is said', () => {
        begin();
        control.deliver({ type: 'trading-lock', locked: false });
        init();
        expect(fakeGateway.builds[0]!.tradingLocked()).toBe(true);
        expect(lockLines()).not.toContain(UNLOCKED);
      });

      it('a false after a refused init does not unlock or say anything', () => {
        begin();
        init({ latched: 'yes' });
        control.deliver({ type: 'trading-lock', locked: false });
        expect(fakeGateway.builds).toEqual([]);
        expect(lockLines()).toEqual([]);
      });

      it('a bad value and then a true: locked, each said', () => {
        begin();
        init();
        control.deliver({ type: 'trading-lock', locked: null });
        control.deliver({ type: 'trading-lock', locked: true });
        expect(fakeGateway.builds[0]!.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([NOT_BOOLEAN, LOCKED]);
      });

      it('still locks on a true after a shutdown began, and says so', async () => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'trading-lock', locked: false });
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'trading-lock', locked: true });
        expect(o.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([UNLOCKED, LOCKED]);
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('locks on a value that is not a boolean after a shutdown began, and says so', async () => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'trading-lock', locked: false });
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'trading-lock', locked: 'false' });
        expect(o.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([UNLOCKED, NOT_BOOLEAN]);
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('ignores a false after a shutdown began: it stays locked, and nothing is said', async () => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'trading-lock', locked: false });
        expect(o.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([]);
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('a false after a shutdown began does not undo a lock that was set before it', async () => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'trading-lock', locked: true });
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'trading-lock', locked: false });
        expect(o.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([LOCKED]);
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('says only fixed phrases, never the value it was given', () => {
        begin();
        init();
        for (const v of [true, false, 'SECRET-TEXT', { k: 'SECRET-TEXT' }, null]) control.deliver({ type: 'trading-lock', locked: v });
        const seen = lockLines();
        expect(seen.length).toBeGreaterThan(0);
        for (const l of seen) expect([LOCKED, UNLOCKED, NOT_BOOLEAN]).toContain(l);
        expect(logs.join(' | ')).not.toContain('SECRET-TEXT');
        expect(JSON.stringify(control.posted)).not.toContain('SECRET-TEXT');
      });
    });

    describe('its production-orders setting (`productionOrdersOn`, step 11b, KaDesk\'s decision 51 point 3)', () => {
      const orderLines = (): string[] => lines('production orders');
      const ON = 'production orders: on';
      const OFF = 'production orders: off';
      const NOT_BOOLEAN = 'production orders refused: the value is not a boolean, so they stay off';
      const setting = () => fakeGateway.builds[0]!.productionOrdersOn!();

      it('is given to the gateway, and is off before main has sent any production-orders message, saying nothing', () => {
        begin();
        init();
        expect(typeof fakeGateway.builds[0]!.productionOrdersOn).toBe('function');
        expect(setting()).toBe(false);
        expect(orderLines()).toEqual([]);
      });

      it('follows a production-orders message, both ways, read at each call, and says each', () => {
        begin();
        init();
        control.deliver({ type: 'production-orders', on: true });
        expect(setting()).toBe(true);
        control.deliver({ type: 'production-orders', on: false });
        expect(setting()).toBe(false);
        control.deliver({ type: 'production-orders', on: true });
        expect(setting()).toBe(true);
        expect(orderLines()).toEqual([ON, OFF, ON]);
      });

      it.each([
        ['text', 'true'],
        ['a number', 1],
        ['null', null],
        ['missing', undefined],
        ['an object', { a: 1 }],
      ])('a value that is %s turns it off, from an on state, and says so', (_name, bad) => {
        begin();
        init();
        control.deliver({ type: 'production-orders', on: true });
        expect(setting()).toBe(true);
        control.deliver({ type: 'production-orders', on: bad });
        expect(setting()).toBe(false);
        expect(orderLines()).toEqual([ON, NOT_BOOLEAN]);
      });

      it('a bad value never turns it on', () => {
        begin();
        init();
        control.deliver({ type: 'production-orders', on: 'true' });
        control.deliver({ type: 'production-orders', on: 1 });
        expect(setting()).toBe(false);
        expect(orderLines()).toEqual([NOT_BOOLEAN, NOT_BOOLEAN]);
      });

      it('a true before init does not turn it on: the gateway is built off, and nothing is said', () => {
        begin();
        control.deliver({ type: 'production-orders', on: true });
        init();
        expect(setting()).toBe(false);
        expect(orderLines()).toEqual([]);
      });

      it('a true after a refused init does not turn it on or say anything', () => {
        begin();
        init({ latched: 'yes' });
        control.deliver({ type: 'production-orders', on: true });
        expect(fakeGateway.builds).toEqual([]);
        expect(orderLines()).toEqual([]);
      });

      it('ignores a true after a shutdown began: it stays off, and nothing is said', async () => {
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'production-orders', on: true });
        expect(setting()).toBe(false);
        expect(orderLines()).toEqual([]);
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('still turns off on a false after a shutdown began, and says so', async () => {
        begin();
        init();
        control.deliver({ type: 'production-orders', on: true });
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'production-orders', on: false });
        expect(setting()).toBe(false);
        expect(orderLines()).toEqual([ON, OFF]);
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('turns off on a value that is not a boolean after a shutdown began, and says so', async () => {
        begin();
        init();
        control.deliver({ type: 'production-orders', on: true });
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'production-orders', on: 'true' });
        expect(setting()).toBe(false);
        expect(orderLines()).toEqual([ON, NOT_BOOLEAN]);
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('is independent of the trading lock: neither message moves the other', () => {
        begin();
        init();
        control.deliver({ type: 'production-orders', on: true });
        expect(fakeGateway.builds[0]!.tradingLocked()).toBe(true);
        control.deliver({ type: 'trading-lock', locked: false });
        control.deliver({ type: 'production-orders', on: false });
        expect(fakeGateway.builds[0]!.tradingLocked()).toBe(false);
        expect(setting()).toBe(false);
      });

      it('says only fixed phrases, never the value it was given', () => {
        begin();
        init();
        for (const v of [true, false, 'SECRET-TEXT', { k: 'SECRET-TEXT' }, null]) control.deliver({ type: 'production-orders', on: v });
        const seen = orderLines();
        expect(seen.length).toBeGreaterThan(0);
        for (const l of seen) expect([ON, OFF, NOT_BOOLEAN]).toContain(l);
        expect(logs.join(' | ')).not.toContain('SECRET-TEXT');
        expect(JSON.stringify(control.posted)).not.toContain('SECRET-TEXT');
      });
    });

    describe("its caps' lift (`caps-lift`, step 13b, KaDesk's decision 59 points 5 to 7)", () => {
      const capsLines = (): string[] => lines('caps');
      const LIFTED = 'caps: lifted';
      const RESTORED = 'caps: restored';
      const NOT_A_TIME = 'caps lift refused: the time is not one to come, so the caps hold';
      const NOW = 1_800_000_000_000;
      const HOUR = 3_600_000;
      let clock: ReturnType<typeof vi.spyOn> | undefined;
      let now = NOW;
      beforeEach(() => {
        now = NOW;
        clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      });
      afterEach(() => {
        clock?.mockRestore();
        clock = undefined;
      });
      const gatewayView = (): boolean => fakeGateway.builds[0]!.capsLifted!();
      const ticketView = (): number | null => fakeTicket.builds[0]!.capsLiftedUntil!();
      const keeperView = (): boolean => fakeKeeper.builds[0]!.capsLifted!();
      const keeperCalls = (): number => fakeKeeper.calls.filter((c) => c === 'capsChanged').length;
      const deliver = (until: unknown): void => control.deliver({ type: 'caps-lift', until });

      it('is given to the gateway, the ticket service and the keeper, and the caps hold before main has sent anything, saying nothing', () => {
        begin();
        init();
        expect(typeof fakeGateway.builds[0]!.capsLifted).toBe('function');
        expect(typeof fakeTicket.builds[0]!.capsLiftedUntil).toBe('function');
        expect(typeof fakeKeeper.builds[0]!.capsLifted).toBe('function');
        expect(gatewayView()).toBe(false);
        expect(ticketView()).toBeNull();
        expect(keeperView()).toBe(false);
        expect(capsLines()).toEqual([]);
        expect(keeperCalls()).toBe(0);
      });

      it('a time to come lifts the caps for each consumer, read live, and says so; a null restores them', () => {
        begin();
        init();
        deliver(NOW + HOUR);
        expect(gatewayView()).toBe(true);
        expect(ticketView()).toBe(NOW + HOUR);
        expect(keeperView()).toBe(true);
        deliver(null);
        expect(gatewayView()).toBe(false);
        expect(ticketView()).toBeNull();
        expect(keeperView()).toBe(false);
        deliver(NOW + 2 * HOUR);
        expect(ticketView()).toBe(NOW + 2 * HOUR);
        expect(capsLines()).toEqual([LIFTED, RESTORED, LIFTED]);
      });

      it('tells the group keeper at each change, after the state is set', () => {
        begin();
        init();
        const seen: boolean[] = [];
        fakeKeeper.onCall = (c) => {
          if (c === 'capsChanged') seen.push(keeperView());
        };
        deliver(NOW + HOUR);
        deliver(null);
        deliver(NOW + HOUR);
        deliver('bad');
        expect(keeperCalls()).toBe(4);
        expect(seen).toEqual([true, false, true, false]);
      });

      it('a keeper whose capsChanged throws harms nothing: the state is set, and the next message is delivered', () => {
        begin();
        init();
        fakeKeeper.throwOnCapsChanged = true;
        deliver(NOW + HOUR);
        expect(gatewayView()).toBe(true);
        deliver(null);
        expect(gatewayView()).toBe(false);
        expect(capsLines()).toEqual([LIFTED, RESTORED]);
        expect(logs).not.toContain('a control message failed: caps-lift');
      });

      it.each([
        ['a time already past', NOW - 1],
        ['now', NOW],
        ['a fraction', NOW + HOUR + 0.5],
        ['two days ahead', NOW + 48 * HOUR],
        ['a lift and a minute and a millisecond ahead', NOW + CAPS_LIFT_MS + 60_001],
        ['zero', 0],
        ['NaN', Number.NaN],
        ['Infinity', Number.POSITIVE_INFINITY],
        ['text', String(NOW + HOUR)],
        ['an object', { until: NOW + HOUR }],
        ['missing', undefined],
      ])('%s: the caps hold, from a lifted state too, and it says so', (_name, bad) => {
        begin();
        init();
        deliver(NOW + HOUR);
        expect(gatewayView()).toBe(true);
        deliver(bad);
        expect(gatewayView()).toBe(false);
        expect(ticketView()).toBeNull();
        expect(keeperView()).toBe(false);
        expect(capsLines()).toEqual([LIFTED, NOT_A_TIME]);
      });

      it('null never lifts, and a bad value on a holding state never lifts either', () => {
        begin();
        init();
        deliver(null);
        deliver('x');
        deliver(Number.NaN);
        deliver(NOW - HOUR);
        expect(gatewayView()).toBe(false);
        expect(ticketView()).toBeNull();
        expect(keeperView()).toBe(false);
      });

      it('a lift before init is ignored: the gateway is built with the caps holding, and nothing is said', () => {
        begin();
        deliver(NOW + HOUR);
        init();
        expect(gatewayView()).toBe(false);
        expect(ticketView()).toBeNull();
        expect(capsLines()).toEqual([]);
      });

      it('a lift after a refused init is ignored', () => {
        begin();
        init({ latched: 'yes' });
        deliver(NOW + HOUR);
        expect(fakeGateway.builds).toEqual([]);
        expect(capsLines()).toEqual([]);
      });

      it('ignores a lift after a shutdown began: the caps hold, and nothing is said', async () => {
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        deliver(NOW + HOUR);
        expect(gatewayView()).toBe(false);
        expect(capsLines()).toEqual([]);
        expect(keeperCalls()).toBe(0);
        clock?.mockRestore();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('a restore applies after a shutdown began', async () => {
        begin();
        init();
        deliver(NOW + HOUR);
        control.deliver({ type: 'shutdown' });
        deliver(null);
        expect(gatewayView()).toBe(false);
        expect(capsLines()).toEqual([LIFTED, RESTORED]);
        expect(keeperCalls()).toBe(2);
        clock?.mockRestore();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('a bad value applies after a shutdown began', async () => {
        begin();
        init();
        deliver(NOW + HOUR);
        control.deliver({ type: 'shutdown' });
        deliver('later');
        expect(gatewayView()).toBe(false);
        expect(capsLines()).toEqual([LIFTED, NOT_A_TIME]);
        clock?.mockRestore();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('ends by itself when its time has come, for each consumer, with no message', () => {
        begin();
        init();
        deliver(NOW + HOUR);
        now = NOW + HOUR - 1;
        expect(gatewayView()).toBe(true);
        expect(ticketView()).toBe(NOW + HOUR);
        expect(keeperView()).toBe(true);
        now = NOW + HOUR;
        expect(gatewayView()).toBe(false);
        expect(ticketView()).toBeNull();
        expect(keeperView()).toBe(false);
        now = NOW + 5 * HOUR;
        expect(gatewayView()).toBe(false);
      });

      it('lifts for a time exactly a lift and a minute ahead, and not for one a millisecond more', () => {
        begin();
        init();
        deliver(NOW + CAPS_LIFT_MS + 60_000);
        expect(gatewayView()).toBe(true);
        expect(ticketView()).toBe(NOW + CAPS_LIFT_MS + 60_000);
        deliver(NOW + CAPS_LIFT_MS + 60_001);
        expect(gatewayView()).toBe(false);
        expect(capsLines()).toEqual([LIFTED, NOT_A_TIME]);
      });

      describe('its timer', () => {
        const EXPIRED = 'caps: restored (expired)';
        const fakeTimers = (): void => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); // the clock stays the spy's

        it('fires at the lift\'s time, restores the caps and tells the keeper once, with no message from main', () => {
          begin();
          init();
          fakeTimers();
          deliver(NOW + HOUR);
          expect(keeperCalls()).toBe(1);
          now = NOW + HOUR - 1;
          vi.advanceTimersByTime(HOUR - 1);
          expect(keeperCalls()).toBe(1);
          expect(capsLines()).toEqual([LIFTED]);
          now = NOW + HOUR;
          const seen: boolean[] = [];
          fakeKeeper.onCall = (c) => {
            if (c === 'capsChanged') seen.push(keeperView());
          };
          vi.advanceTimersByTime(1);
          expect(keeperCalls()).toBe(2);
          expect(seen).toEqual([false]); // after the state is set
          expect(capsLines()).toEqual([LIFTED, EXPIRED]);
          vi.advanceTimersByTime(10 * HOUR);
          expect(keeperCalls()).toBe(2);
          deliver(null); // main's null, late: no change
          expect(keeperCalls()).toBe(2);
          expect(capsLines()).toEqual([LIFTED, EXPIRED]);
        });

        it('is one timer for a lift', () => {
          begin();
          init();
          fakeTimers();
          const before = vi.getTimerCount();
          deliver(NOW + HOUR);
          expect(vi.getTimerCount()).toBe(before + 1);
        });

        it('is cleared by a restore, so it never fires', () => {
          begin();
          init();
          fakeTimers();
          const before = vi.getTimerCount();
          deliver(NOW + HOUR);
          deliver(null);
          expect(vi.getTimerCount()).toBe(before);
          now = NOW + 2 * HOUR;
          vi.advanceTimersByTime(2 * HOUR);
          expect(keeperCalls()).toBe(2);
          expect(capsLines()).toEqual([LIFTED, RESTORED]);
        });

        it('is cleared by a refused value, so it never fires', () => {
          begin();
          init();
          fakeTimers();
          const before = vi.getTimerCount();
          deliver(NOW + HOUR);
          deliver('later');
          expect(vi.getTimerCount()).toBe(before);
          now = NOW + 2 * HOUR;
          vi.advanceTimersByTime(2 * HOUR);
          expect(keeperCalls()).toBe(2);
          expect(capsLines()).toEqual([LIFTED, NOT_A_TIME]);
        });

        it('is replaced by a new lift: the first time passes with the caps still lifted, and the new time ends it once', () => {
          begin();
          init();
          fakeTimers();
          const before = vi.getTimerCount();
          deliver(NOW + HOUR);
          deliver(NOW + 2 * HOUR);
          expect(vi.getTimerCount()).toBe(before + 1);
          now = NOW + HOUR;
          vi.advanceTimersByTime(HOUR);
          expect(keeperView()).toBe(true);
          expect(keeperCalls()).toBe(2);
          now = NOW + 2 * HOUR;
          vi.advanceTimersByTime(HOUR);
          expect(keeperView()).toBe(false);
          expect(keeperCalls()).toBe(3);
          expect(capsLines()).toEqual([LIFTED, LIFTED, EXPIRED]);
        });

        it('is not armed by a lift that is ignored before init', () => {
          begin();
          fakeTimers();
          const before = vi.getTimerCount();
          deliver(NOW + HOUR);
          expect(vi.getTimerCount()).toBe(before);
          expect(capsLines()).toEqual([]);
        });
      });

      describe('a change of the stored value', () => {
        it('is all that tells the keeper and says a line: a null while the caps hold says nothing, at each core ready', () => {
          begin();
          init();
          deliver(null);
          deliver(null);
          expect(keeperCalls()).toBe(0);
          expect(capsLines()).toEqual([]);
          deliver(NOW + HOUR);
          deliver(null);
          deliver(null);
          expect(keeperCalls()).toBe(2);
          expect(capsLines()).toEqual([LIFTED, RESTORED]);
        });

        it('a refused value while the caps hold says its line but does not tell the keeper', () => {
          begin();
          init();
          deliver('x');
          expect(keeperCalls()).toBe(0);
          expect(capsLines()).toEqual([NOT_A_TIME]);
        });

        it('the same time twice is one change', () => {
          begin();
          init();
          deliver(NOW + HOUR);
          deliver(NOW + HOUR);
          expect(keeperCalls()).toBe(1);
          expect(capsLines()).toEqual([LIFTED]);
          expect(gatewayView()).toBe(true);
        });

        it('compares the stored value, not the live view: a null after the time has passed but before the timer fired is a change', () => {
          begin();
          init();
          deliver(NOW + HOUR);
          now = NOW + 2 * HOUR;
          expect(gatewayView()).toBe(false);
          deliver(null);
          expect(keeperCalls()).toBe(2);
          expect(capsLines()).toEqual([LIFTED, RESTORED]);
        });
      });

      it('is independent of the production-orders setting and the trading lock', () => {
        begin();
        init();
        deliver(NOW + HOUR);
        expect(fakeGateway.builds[0]!.productionOrdersOn!()).toBe(false);
        expect(fakeGateway.builds[0]!.tradingLocked()).toBe(true);
        control.deliver({ type: 'production-orders', on: true });
        control.deliver({ type: 'production-orders', on: false });
        expect(gatewayView()).toBe(true);
      });

      it('says only fixed phrases, never the value it was given', () => {
        begin();
        init();
        for (const v of [NOW + HOUR, null, 'SECRET-TEXT', { k: 'SECRET-TEXT' }, Number.NaN]) deliver(v);
        const seen = capsLines();
        expect(seen.length).toBeGreaterThan(0);
        for (const l of seen) expect([LIFTED, RESTORED, NOT_A_TIME]).toContain(l);
        expect(logs.join(' | ')).not.toContain('SECRET-TEXT');
        expect(JSON.stringify(control.posted)).not.toContain('SECRET-TEXT');
      });
    });

    it("reads the reconciler's `ready()` for `ordersChecked`, at each call", () => {
      begin();
      init();
      const o = fakeGateway.builds[0]!;
      expect(o.ordersChecked()).toBe(false);
      reconcilerReady = true;
      expect(o.ordersChecked()).toBe(true);
      reconcilerReady = false;
      expect(o.ordersChecked()).toBe(false);
    });

    it("reads the live module's `privateLive()` for `privateLive`, at each call", () => {
      begin();
      init();
      const o = fakeGateway.builds[0]!;
      expect(o.privateLive()).toBe(false);
      fakeLive.privateLiveNow = true;
      expect(o.privateLive()).toBe(true);
      fakeLive.privateLiveNow = false;
      expect(o.privateLive()).toBe(false);
    });

    it('answers false for `privateLive` when the live module could not be started (never true for a missing module)', () => {
      fakeLive.failStart = true;
      fakeLive.privateLiveNow = true; // never asked: there is no module
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1); // a real run does not depend on the live module
      expect(fakeGateway.builds[0]!.privateLive()).toBe(false);
    });

    it("reads the live module's `privateSilentMs()` for `privateSilentMs`, at each call", () => {
      begin();
      init();
      const o = fakeGateway.builds[0]!;
      expect(o.privateSilentMs()).toBeUndefined();
      fakeLive.privateSilentNow = 1_234;
      expect(o.privateSilentMs()).toBe(1_234);
      fakeLive.privateSilentNow = 0;
      expect(o.privateSilentMs()).toBe(0);
      fakeLive.privateSilentNow = undefined;
      expect(o.privateSilentMs()).toBeUndefined();
    });

    it('answers undefined for `privateSilentMs` when the live module could not be started', () => {
      fakeLive.failStart = true;
      fakeLive.privateSilentNow = 1_234; // never asked: there is no module
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeGateway.builds[0]!.privateSilentMs()).toBeUndefined();
    });

    it("reads the live module's `bookForOrders(ticker)` for `book`, with the ticker, at each call", () => {
      begin();
      init();
      const o = fakeGateway.builds[0]!;
      const first: BookForOrders = { feedLive: true, silentMs: 100, reliable: true, bestBid: 4_000, bestAsk: 4_200 };
      const second: BookForOrders = { feedLive: false, silentMs: undefined, reliable: false, bestBid: null, bestAsk: null };
      expect(o.book('KXTEST-1')).toBeUndefined(); // not watched
      fakeLive.books['KXTEST-1'] = first;
      expect(o.book('KXTEST-1')).toBe(first);
      expect(o.book('KXTEST-2')).toBeUndefined();
      fakeLive.books['KXTEST-1'] = second;
      expect(o.book('KXTEST-1')).toBe(second);
      expect(fakeLive.bookAsked).toEqual(['KXTEST-1', 'KXTEST-1', 'KXTEST-2', 'KXTEST-1']);
    });

    it('answers undefined for `book` when the live module could not be started', () => {
      fakeLive.failStart = true;
      fakeLive.books['KXTEST-1'] = { feedLive: true, silentMs: 1, reliable: true, bestBid: 1, bestAsk: 2 }; // never asked: there is no module
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeGateway.builds[0]!.book('KXTEST-1')).toBeUndefined();
      expect(fakeLive.bookAsked).toEqual([]);
    });

    describe('its fee lookup (`feeOf`)', () => {
      const MARKET = 'KXTEST-26JAN01-T50';
      const EVENT = 'KXTEST-26JAN01';
      /** A REST client that records each read as `[method, argument, priority]`. */
      const priorityRest = () => {
        const calls: [string, unknown, unknown][] = [];
        const client = {
          marketRaw: async (ticker: string, priority?: unknown) => {
            calls.push(['marketRaw', ticker, priority]);
            return { event_ticker: EVENT };
          },
          eventWithMarkets: async (ticker: string, priority?: unknown) => {
            calls.push(['eventWithMarkets', ticker, priority]);
            return parseEventWithMarkets({ event: { ...syntheticEvent({ event_ticker: ticker }), markets: [syntheticMarket()] } });
          },
          series: async (ticker: string, priority?: unknown) => {
            calls.push(['series', ticker, priority]);
            return parseSeries(syntheticSeries({ ticker: 'KXTEST', fee_type: 'quadratic', fee_multiplier: 0.07 }));
          },
          seriesFeeChanges: async (_o: unknown, priority?: unknown) => {
            calls.push(['seriesFeeChanges', _o, priority]);
            return Object.assign([], { skipped: 0 });
          },
          eventFeeChanges: (o: unknown, priority?: unknown) => {
            calls.push(['eventFeeChanges', o, priority]);
            return (async function* () {
              yield Object.assign([], { skipped: 0 });
            })();
          },
        };
        return { client, calls };
      };

      it("reads the given ticker's market, then the event, series and both fee-change lists, every read at the order path's priority", async () => {
        const rest = priorityRest();
        begin({ createKalshiRest: () => ({ client: rest.client as never, limiter: REST_LIMITER as never }) });
        init();
        const fee = await fakeGateway.builds[0]!.feeOf(MARKET);
        expect(fee?.eventTicker).toBe(EVENT);
        expect(rest.calls[0]).toEqual(['marketRaw', MARKET, Priority.Orders]);
        expect(rest.calls.map((c) => c[0])).toEqual(['marketRaw', 'eventWithMarkets', 'series', 'seriesFeeChanges', 'eventFeeChanges']);
        expect(rest.calls.every((c) => c[2] === Priority.Orders)).toBe(true);
        expect(Priority.Orders).toBeLessThan(Priority.Interactive); // served first
      });

      it('asks about each ticker it is given', async () => {
        const rest = priorityRest();
        begin({ createKalshiRest: () => ({ client: rest.client as never, limiter: REST_LIMITER as never }) });
        init();
        await fakeGateway.builds[0]!.feeOf('KXA-26JAN01-T1');
        await fakeGateway.builds[0]!.feeOf('KXB-26JAN01-T2');
        expect(rest.calls.filter((c) => c[0] === 'marketRaw').map((c) => c[1])).toEqual(['KXA-26JAN01-T1', 'KXB-26JAN01-T2']);
      });

      it("uses the machine's clock (`Date.now`), read at each lookup, for its reads and its fee", async () => {
        const rest = priorityRest();
        begin({ createKalshiRest: () => ({ client: rest.client as never, limiter: REST_LIMITER as never }) });
        init();
        const now = vi.spyOn(Date, 'now');
        try {
          const fee = await fakeGateway.builds[0]!.feeOf(MARKET);
          expect(now).toHaveBeenCalled();
          expect(fee?.largestSince(Date.now())).toEqual(parseExactDecimal('0.07'));
        } finally {
          now.mockRestore();
        }
      });
    });

    it("reads a market through the REST client at the order path's priority", async () => {
      const market = vi.fn(async (ticker: string) => ({ ticker }));
      begin({ createKalshiRest: () => ({ client: { market } as never, limiter: REST_LIMITER as never }) });
      init();
      const got = await fakeGateway.builds[0]!.market('KXTEST-1');
      expect(got).toEqual({ ticker: 'KXTEST-1' });
      expect(market).toHaveBeenCalledWith('KXTEST-1', Priority.Orders);
    });

    it("passes the gateway's lines to main as they are", () => {
      begin();
      init();
      fakeGateway.builds[0]!.log('gateway: an order was refused');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'gateway: an order was refused' });
    });

    it('builds none in a simulated run (nor the reconciler)', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      begin();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      expect(fakeGateway.builds).toEqual([]);
      expect(order).not.toContain('reconciler start');
      expect(order).not.toContain('gateway build');
    });

    it('builds none without a ledger', () => {
      begin({ startLedger: undefined });
      init();
      expect(fakeOrders.clients).toHaveLength(1);
      expect(fakeGateway.builds).toEqual([]);
    });

    it('builds none without an order client', () => {
      fakeOrders.throwOnClient = true;
      begin();
      init();
      expect(fakeGateway.builds).toEqual([]);
    });

    it('builds none when the reconciler could not be built or started', () => {
      begin({
        startOrderReconciler: () => {
          throw new Error('C:\\secret\\orders is locked');
        },
      });
      init();
      expect(diagnostics()).toContain('ledger: the order check could not be started');
      expect(fakeGateway.builds).toEqual([]);
      expect(order).not.toContain('gateway build');
    });

    it('builds none when the keeper could not be built (no group can be carried)', () => {
      fakeKeeper.throwOnBuild = true;
      begin();
      init();
      expect(fakeGateway.builds).toEqual([]);
    });

    it('builds none, and stops none, when init fails', async () => {
      fakeLive.throwOnFeedListen = true;
      begin();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeGateway.builds).toEqual([]);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeGateway.stops).toBe(0);
    });

    it('tells main one fixed line, and the core goes on, when the build throws', async () => {
      fakeGateway.throwOnBuild = true;
      begin();
      init();
      expect(diagnostics().filter((d) => d === BUILD_FAILED)).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      expect(exit).not.toHaveBeenCalled();
      expect(order).toEqual(['reconciler start', 'gateway build']); // the reconciler runs on (the build was tried, and threw)
      expect(fakeOrders.clients).toHaveLength(1);
      expect(fakeKeeper.builds).toHaveLength(1);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeGateway.stops).toBe(0); // none to stop
      expect(order).toEqual(['reconciler start', 'gateway build', 'reconciler stop', 'tracker stop', 'ledger stop']);
    });
  });

  // A trading key held for cancels only (the owner's decision, 2026-11-23): the `keys` case passes the flag on, and the order client and the gateway ask the keys' own answer.
  describe('a trading key for cancels only', () => {
    const pem = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const KEYS = { type: 'keys', read: { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-0001', pem: pem() }, trading: { keyId: 'a1b2c3d4-0000-4000-8000-tradingkeyid-002', pem: pem() } } as const;
    const answers = () => [fakeGateway.builds[0]!.ordersAllowed!(), fakeOrders.clients[0]!.ordersAllowed!()];

    it('gives the order client and the gateway the keys own answer: false until a trading key without the flag arrives, and replaced with each message', () => {
      begin();
      init();
      expect(answers()).toEqual([false, false]); // no keys yet
      control.deliver(KEYS);
      expect(answers()).toEqual([true, true]);
      control.deliver({ ...KEYS, cancelsOnly: true });
      expect(answers()).toEqual([false, false]);
      control.deliver({ ...KEYS, cancelsOnly: false });
      expect(answers()).toEqual([true, true]);
      control.deliver({ ...KEYS, cancelsOnly: 'true' } as never);
      expect(answers()).toEqual([false, false]);
      control.deliver({ ...KEYS, cancelsOnly: undefined });
      expect(answers()).toEqual([true, true]);
      control.deliver({ ...KEYS, trading: null } as never);
      expect(answers()).toEqual([false, false]);
    });

    it('keeps the trading key for cancels with the flag set', () => {
      begin();
      init();
      control.deliver({ ...KEYS, canMove: true, cancelsOnly: true });
      expect(fakeOrders.clients[0]!.tradingKey()).toBeDefined();
      expect(answers()).toEqual([false, false]);
    });
  });

  // The shard funding (Kenning's decision 42): the gateway and the account view are given it in a real run, it starts once the ledger is ready and the read key is held, hears the
  // fills and stops in the shutdown. `funding/funding.ts` has its own tests; the stand-in here is what the wiring was given.
  describe('the shard funding (Kenning\'s decision 42)', () => {
    const pem = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const KEYS = { type: 'keys', read: { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-0001', pem: pem() }, trading: { keyId: 'a1b2c3d4-0000-4000-8000-tradingkeyid-002', pem: pem() }, canMove: true };
    let builds: Parameters<NonNullable<CoreDeps['createFunding']>>[0][];
    let calls: string[];
    const standIn: NonNullable<CoreDeps['createFunding']> = (o) => {
      builds.push(o);
      return {
        assess: async () => ({ kind: 'skip' as const }), moveFor: async () => ({ kind: 'moved' as const }), status: () => ({ state: 'kept' }) as never,
        start: () => void calls.push('start'), onFill: () => void calls.push('fill'), onStopsChanged: () => void calls.push('stops'),
        onChange: (fn) => (calls.push('subscribed'), () => void calls.push(`unsubscribed ${typeof fn}`)),
        stop: () => void (order.push('funding stop'), calls.push('stop')),
      };
    };
    beforeEach(() => void ((builds = []), (calls = [])));
    // The fill catch-up's stand-in runs the start-up check (Kenning's decision 62) at its start, as its first round would: the ledger held no fills, the round brings `fills` (none: clean).
    const firstRound = (fills: readonly unknown[] = []): Partial<CoreDeps> => ({ startFillCatchUp: (r) => ({ start: () => void ((ledgerStub.fillsSince = async () => []), r.beforeFirstRound!().then(() => r.onFirstRound!(fills as never))), recheck: () => undefined, stop: () => undefined, stats: () => CATCH_UP_STATS }) });

    it('is built once in a real run and handed to the gateway and the account view, which read its status and follow its changes', () => {
      begin({ createFunding: standIn });
      init();
      expect(builds).toHaveLength(1);
      const funding = fakeGateway.builds[0]!.funding!;
      expect(funding.moveFor).toBeTypeOf('function');
      const view = fakeAccountView.builds[0]!;
      expect(view.funding?.()).toEqual({ state: 'kept' });
      const release = view.onFundingChanged!(() => undefined);
      expect(calls).toEqual(['subscribed']);
      release();
      expect(calls).toEqual(['subscribed', 'unsubscribed function']);
    });

    it('is told the money key, the trading account and the owner\'s settings as the core holds them, at each use; no start-up check settled, and no group tripped', () => {
      begin({ createFunding: standIn });
      init();
      const o = builds[0]!;
      expect([o.canMove(), o.account(), o.productionOn(), o.locked(), o.latched(), o.shuttingDown(), o.capsLifted?.(), o.startUpSettled(), o.groupTripped()]).toEqual([false, undefined, false, true, false, false, false, false, false]);
      control.deliver(KEYS);
      expect([o.canMove(), o.account()]).toEqual([true, 0]);
      control.deliver({ ...KEYS, canMove: false });
      expect(o.canMove()).toBe(false);
    });

    it('is built in a simulated run never: no gateway, no funding', () => {
      begin({ createFunding: standIn });
      init({ synthetic: true });
      expect(builds).toEqual([]);
      expect(fakeGateway.builds).toEqual([]);
    });

    it('starts once the ledger is ready and the read key is held, and only once', () => {
      begin({ createFunding: standIn });
      init();
      expect(calls).toEqual([]); // ready ledger, no keys yet
      control.deliver(KEYS);
      control.deliver(KEYS);
      expect(calls).toEqual(['start']);
    });

    it('waits for a ledger that is not ready, and starts when it says it is', () => {
      ledgerReady = false;
      begin({ createFunding: standIn });
      init();
      control.deliver(KEYS);
      expect(calls).toEqual([]);
      ledgerReady = true;
      ledgerSays!('ledger: ready');
      expect(calls).toEqual(['start']);
    });

    it('hears each fill the private feed delivers, and no other event', () => {
      begin({ createFunding: standIn });
      init();
      for (const l of fakeLive.privateListeners) void l({ kind: 'fill', fill: { tsMs: Date.now() }, raw: '{}' } as unknown as PrivateEvent);
      for (const l of fakeLive.privateListeners) void l({ kind: 'order', order: { orderId: 'K-1', status: 'resting', fillCount: 0 } } as unknown as PrivateEvent);
      expect(calls).toEqual(['fill']);
    });

    it('tells the funding at each latch, trading lock and production-orders message, and when a group trips, so its floor checks at once', () => {
      begin({ createFunding: standIn });
      init();
      calls = [];
      control.deliver({ type: 'latch', latched: true });
      expect(calls).toEqual(['stops']);
      control.deliver({ type: 'latch', latched: false });
      expect(calls).toEqual(['stops', 'stops']);
      calls = [];
      control.deliver({ type: 'trading-lock', locked: false });
      expect(calls).toEqual(['stops']);
      control.deliver({ type: 'trading-lock', locked: true });
      expect(calls).toEqual(['stops', 'stops']);
      calls = [];
      control.deliver({ type: 'production-orders', on: true });
      expect(calls).toEqual(['stops']);
      control.deliver({ type: 'production-orders', on: false });
      expect(calls).toEqual(['stops', 'stops']);
      calls = [];
      fakeKeeper.builds[0]!.tripped('live');
      expect(calls).toEqual(['stops']);
    });

    it('tells the funding only after the state changed, so the floor it kicks sees the new stop', async () => {
      const seen: string[] = [];
      let tripped = false;
      begin({
        ...firstRound(),
        createFunding: (o) => ({ ...standIn(o), onStopsChanged: () => void seen.push(`${o.latched()} ${o.locked()} ${o.productionOn()} ${o.groupTripped()}`) }),
        createGroupKeepers: (o) => ({ ...fakeKeeper.create(o), isTripped: () => tripped }) as never,
      });
      init();
      await until(() => builds[0]!.startUpSettled() === true, 'the clean start-up check');
      seen.length = 0;
      control.deliver({ type: 'trading-lock', locked: false });
      control.deliver({ type: 'production-orders', on: true });
      control.deliver({ type: 'latch', latched: true });
      control.deliver({ type: 'latch', latched: false });
      control.deliver({ type: 'trading-lock', locked: true });
      tripped = true;
      fakeKeeper.builds[0]!.tripped('live');
      // latched, locked, production on, a tripped group: each line is the state the message (or the trip) had just made.
      expect(seen).toEqual(['false false false false', 'false false true false', 'true false true false', 'false false true false', 'false true true false', 'false true true true']);
    });

    it('is told of a stop that a funding throws on, and goes on', () => {
      begin({ createFunding: (o) => ({ ...standIn(o), onStopsChanged: () => { throw new Error('boom'); } }) });
      init();
      expect(() => control.deliver({ type: 'trading-lock', locked: true })).not.toThrow();
      expect(() => fakeKeeper.builds[0]!.tripped('live')).not.toThrow();
      expect(control.posted.some((m) => m.type === 'order-group-tripped')).toBe(true);
    });

    it('stops in the shutdown, once, right after the gateway', async () => {
      begin({ createFunding: standIn });
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(calls).toEqual(['stop']);
      expect(order).toEqual(['reconciler start', 'gateway build', 'gateway stop', 'funding stop', 'reconciler stop', 'tracker stop', 'ledger stop']);
    });

    it('re-reads the core own stops at each use: the lock, the production setting, the latch, the start-up check settled, a tripped group and the shutdown', async () => {
      let tripped = false;
      begin({ ...firstRound(), createFunding: standIn, createGroupKeepers: (o) => ({ ...fakeKeeper.create(o), isTripped: () => tripped }) as never });
      init();
      const o = builds[0]!;
      const stops = (): boolean[] => [o.locked(), o.productionOn(), o.latched(), o.startUpSettled(), o.groupTripped(), o.shuttingDown()];
      expect(stops()).toEqual([true, false, false, false, false, false]); // the start-up check (Kenning's decision 62) runs after the ledger's read: not settled yet
      await until(() => o.startUpSettled() === true, 'the clean start-up check');
      expect(stops()).toEqual([true, false, false, true, false, false]);
      control.deliver({ type: 'trading-lock', locked: false });
      expect(stops()).toEqual([false, false, false, true, false, false]);
      control.deliver({ type: 'production-orders', on: true });
      expect(stops()).toEqual([false, true, false, true, false, false]);
      control.deliver({ type: 'latch', latched: true });
      expect(stops()).toEqual([false, true, true, true, false, false]);
      tripped = true;
      expect(stops()).toEqual([false, true, true, true, true, false]);
      tripped = false;
      control.deliver({ type: 'latch', latched: false });
      control.deliver({ type: 'production-orders', on: false });
      control.deliver({ type: 'trading-lock', locked: true });
      expect(stops()).toEqual([true, false, false, true, false, false]);
      control.deliver({ type: 'shutdown' });
      expect(o.shuttingDown()).toBe(true);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it.each([[false, true], ['yes', true], [true, false]] as const)('tells main of a trip while closed (3 contracts on shard 2 before the run) itself unless the keepers answer exactly true (%j: %j); the check settles', async (answer, told) => {
      begin({ ...firstRound([{ tradeId: 'T-1', orderId: 'K-1', tsMs: Date.now() - 60_000, count: 300, exchangeIndex: 2 }]), createFunding: standIn, createGroupKeepers: (o) => ({ ...fakeKeeper.create(o), tripWhileClosed: () => answer }) as never });
      init();
      await until(() => builds[0]!.startUpSettled() === true, 'the settled start-up check');
      expect(control.posted.filter((m) => m.type === 'order-group-tripped')).toEqual(told ? [{ type: 'order-group-tripped', why: 'while-closed' }] : []);
    });

    describe('the transfer client keys and the cash reads', () => {
      type Seen = { url: string; method: string; key: string | null };
      let seen: Seen[];
      beforeEach(() => {
        seen = [];
        vi.stubGlobal(
          'fetch',
          vi.fn(async (url: string, init?: { method?: string; headers?: Record<string, string> | Headers }) => {
            seen.push({ url: String(url), method: init?.method ?? 'GET', key: new Headers(init?.headers).get('KALSHI-ACCESS-KEY') });
            return new Response(JSON.stringify({ transfer_id: 'T-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
          }),
        );
      });
      afterEach(() => void vi.unstubAllGlobals());
      const transfers = (): Seen[] => seen.filter((r) => r.url.includes('intra_exchange_instance_transfer'));
      const move = { from: 0, to: 2, amountCenticents: 1_000, clientTransferId: 'move-1', mayStillSend: () => true };

      it('signs a move with the trading key id and a transfer read with the read key id', async () => {
        begin({ createFunding: standIn });
        init();
        control.deliver(KEYS);
        const client = builds[0]!.client;
        await client.move(move);
        await client.status('T-1');
        expect(transfers().map((r) => [r.method, r.key])).toEqual([
          ['POST', KEYS.trading.keyId],
          ['GET', KEYS.read.keyId],
        ]);
      });

      it('refuses a move with `no-money-key` and fetches nothing when the core key cannot move cash', async () => {
        begin({ createFunding: standIn });
        init();
        control.deliver({ ...KEYS, canMove: false });
        expect(await builds[0]!.client.move(move)).toEqual({ kind: 'refused', status: 0, code: 'no-money-key' });
        expect(transfers()).toEqual([]);
      });

      it('reads a shard cash at the tier asked for, and the cash on its way out at each read', async () => {
        const shardBalance = vi.fn(async (_auth: unknown, _shard: number, _priority: Priority) => ({ balance: 5_000_000, portfolioValue: 0, updatedTs: null }));
        (ledgerStub as unknown as { openOrders: () => Promise<unknown[]> }).openOrders = async () => [];
        begin({
          createFunding: standIn,
          createKalshiRest: () => ({ client: { shardBalance } as never, limiter: REST_LIMITER as never }),
          createOrderClient: () => ({ getOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }) }) as never,
        });
        init();
        control.deliver(KEYS);
        const o = builds[0]!;
        const out = vi.spyOn(o.store, 'pendingOutMicro');
        await o.cash.available(0, { fresh: true });
        await o.cash.available(0, { fresh: true, background: true });
        expect(shardBalance.mock.calls.map((c) => [c[1], c[2]])).toEqual([[0, Priority.Orders], [0, Priority.Background]]);
        expect(out.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(out.mock.calls[0]![0]).toBe(0);
        expect(Number.isSafeInteger(out.mock.calls[0]![1])).toBe(true);
      });
    });

    it('the cash view says a read that failed, and says nothing once the core is shutting down', async () => {
      const shardBalance = vi.fn(async () => {
        throw new Error('cut off');
      });
      (ledgerStub as unknown as { openOrders: () => Promise<unknown[]> }).openOrders = async () => [];
      begin({
        createFunding: standIn,
        createKalshiRest: () => ({ client: { shardBalance } as never, limiter: REST_LIMITER as never }),
        createOrderClient: () => ({ getOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }) }) as never,
      });
      init();
      control.deliver(KEYS);
      const cash = builds[0]!.cash;
      const LINE = "funding: a shard's cash could not be read";
      await cash.available(0, { fresh: true });
      expect(diagnostics().filter((d) => d === LINE)).toHaveLength(1);
      control.deliver({ type: 'shutdown' });
      await cash.available(2, { fresh: true });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(shardBalance).toHaveBeenCalledTimes(2); // the second read ran, and failed
      expect(diagnostics().filter((d) => d === LINE)).toHaveLength(1);
    });

    it('a funding that cannot be built leaves the gateway built without it, with one fixed line', () => {
      begin({
        createFunding: () => {
          throw new Error('no funding for KXSECRET-1');
        },
      });
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeGateway.builds[0]!.funding).toBeUndefined();
      expect(diagnostics()).toContain('funding: could not be set up');
      expect(diagnostics().join('\n')).not.toContain('KXSECRET');
    });
  });

  describe('stopping it', () => {
    it('stops it in the shutdown, before the reconciler and the tracker, and once however often the shutdown is asked', async () => {
      begin();
      init();
      expect(fakeGateway.stops).toBe(0);
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(fakeGateway.stops).toBe(1);
      expect(order).toEqual(['reconciler start', 'gateway build', 'gateway stop', 'reconciler stop', 'tracker stop', 'ledger stop']);
    });

    it("stops it before the live module's synchronous stop", async () => {
      begin({
        startLive: (o) => {
          const wiring = fakeLive.start(o);
          const stopSync = wiring.stopSync.bind(wiring);
          wiring.stopSync = () => {
            order.push('live stopSync');
            stopSync();
          };
          return wiring;
        },
      });
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(order.indexOf('gateway stop')).toBeGreaterThan(-1);
      expect(order.indexOf('live stopSync')).toBeGreaterThan(-1);
      expect(order.indexOf('gateway stop')).toBeLessThan(order.indexOf('live stopSync'));
    });

    it('stops it before the group keeper too', async () => {
      begin();
      fakeKeeper.onCall = (call) => {
        if (call === 'stop') order.push('keeper stop');
      };
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(order.indexOf('gateway stop')).toBeGreaterThan(-1);
      expect(order.indexOf('gateway stop')).toBeLessThan(order.indexOf('keeper stop'));
    });

    it('a stop that throws is one fixed line, and the rest of the shutdown goes on', async () => {
      fakeGateway.throwOnStop = true;
      begin();
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(logs.filter((l) => l === 'the order gateway could not be stopped cleanly')).toHaveLength(1);
      expect(fakeGateway.stops).toBe(1); // not tried again
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      expect(order).toEqual(['reconciler start', 'gateway build', 'gateway stop', 'reconciler stop', 'tracker stop', 'ledger stop']);
    });
  });

  // The gateway's portfolio reads and its latest fill (step 9b-ii, KaDesk's decision 36 point 3).
  describe('its portfolio reads and its latest fill (step 9b-ii)', () => {
    const pemText = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const KEY_A = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-000A', pem: pemText() };
    const KEY_B = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-000B', pem: pemText() };
    const POSITIONS = { sentinel: 'the positions' };
    const BALANCE = { sentinel: 'the balance' };
    /** A REST client that records each portfolio read as `[method, ...arguments]`. */
    const portfolioRest = () => {
      const calls: unknown[][] = [];
      const client = {
        positions: async (...args: unknown[]) => {
          calls.push(['positions', ...args]);
          return POSITIONS;
        },
        userDataTimestamp: async (...args: unknown[]) => {
          calls.push(['userDataTimestamp', ...args]);
          return 1_700_000_000_000;
        },
        balance: async (...args: unknown[]) => {
          calls.push(['balance', ...args]);
          return BALANCE;
        },
      };
      return { client, calls };
    };
    const beginWith = (client: unknown): void => begin({ createKalshiRest: () => ({ client: client as never, limiter: REST_LIMITER as never }) });
    const emitAll = (e: unknown): void => {
      for (const l of fakeLive.privateListeners) void l(e as PrivateEvent);
    };
    const fillAt = (tsMs: unknown) => ({ kind: 'fill', fill: { tsMs }, raw: '{}' });

    describe('the portfolio', () => {
      it('names the subaccount it is given in the positions read: each call its own, never a fixed 0', async () => {
        const rest = portfolioRest();
        beginWith(rest.client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const portfolio = fakeGateway.builds[0]!.portfolio;
        await portfolio.positions('KXTEST-26NOV17', 7);
        await portfolio.positions('KXTEST-26NOV17', 63);
        await portfolio.positions('KXTEST-26NOV17', 0);
        expect(rest.calls.map((c) => c[2])).toEqual([
          { eventTicker: 'KXTEST-26NOV17', subaccount: 7 },
          { eventTicker: 'KXTEST-26NOV17', subaccount: 63 },
          { eventTicker: 'KXTEST-26NOV17', subaccount: 0 },
        ]);
      });

      it("reads the event's positions of the account it is given (0 here) with the read key, at the order path's priority", async () => {
        const rest = portfolioRest();
        beginWith(rest.client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const answer = await fakeGateway.builds[0]!.portfolio.positions('KXTEST-26NOV17', 0);
        expect(answer).toBe(POSITIONS);
        expect(rest.calls).toHaveLength(1);
        const [method, auth, query, priority] = rest.calls[0]! as [string, { keyId: string }, unknown, unknown];
        expect(method).toBe('positions');
        expect(auth.keyId).toBe(KEY_A.keyId);
        expect(query).toEqual({ eventTicker: 'KXTEST-26NOV17', subaccount: 0 });
        expect(priority).toBe(Priority.Orders);
      });

      it("reads Kalshi's user-data timestamp with the read key, at the order path's priority", async () => {
        const rest = portfolioRest();
        beginWith(rest.client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const at = await fakeGateway.builds[0]!.portfolio.userDataTimestamp();
        expect(at).toBe(1_700_000_000_000);
        expect(rest.calls).toHaveLength(1);
        const [method, auth, priority] = rest.calls[0]! as [string, { keyId: string }, unknown];
        expect(method).toBe('userDataTimestamp');
        expect(auth.keyId).toBe(KEY_A.keyId);
        expect(priority).toBe(Priority.Orders);
      });

      it("gives the ticket its own positions read: the event and account asked, the read key, at the interactive priority, and rejecting without a key", async () => {
        const rest = portfolioRest();
        beginWith(rest.client);
        init();
        const { positions } = fakeTicket.builds[0]!;
        await expect(positions('KXTEST-26NOV17', 7)).rejects.toThrow('no read key');
        expect(rest.calls).toEqual([]);
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        expect(await positions('KXTEST-26NOV17', 7)).toBe(POSITIONS);
        expect(rest.calls).toHaveLength(1);
        const [method, auth, query, priority] = rest.calls[0]! as [string, { keyId: string }, unknown, unknown];
        expect(method).toBe('positions');
        expect(auth.keyId).toBe(KEY_A.keyId);
        expect(query).toEqual({ eventTicker: 'KXTEST-26NOV17', subaccount: 7 });
        expect(priority).toBe(Priority.Interactive);
        control.deliver({ type: 'keys', read: null, trading: null });
        await expect(positions('KXTEST-26NOV17', 7)).rejects.toThrow('no read key');
        expect(rest.calls).toHaveLength(1);
      });

      it('takes the read key at each call: a replaced key is used at once, and a cleared one is not', async () => {
        const rest = portfolioRest();
        beginWith(rest.client);
        init();
        const portfolio = fakeGateway.builds[0]!.portfolio;
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        await portfolio.positions('KXTEST-26NOV17', 0);
        control.deliver({ type: 'keys', read: KEY_B, trading: null });
        await portfolio.positions('KXTEST-26NOV17', 0);
        await portfolio.userDataTimestamp();
        expect(rest.calls.map((c) => (c[1] as { keyId: string }).keyId)).toEqual([KEY_A.keyId, KEY_B.keyId, KEY_B.keyId]);
        control.deliver({ type: 'keys', read: null, trading: null });
        await expect(portfolio.positions('KXTEST-26NOV17', 0)).rejects.toThrow();
        expect(rest.calls).toHaveLength(3);
      });

      it('rejects, without calling the REST client, when there is no read key', async () => {
        const rest = portfolioRest();
        beginWith(rest.client);
        init();
        const portfolio = fakeGateway.builds[0]!.portfolio;
        await expect(portfolio.positions('KXTEST-26NOV17', 0)).rejects.toThrow();
        await expect(portfolio.userDataTimestamp()).rejects.toThrow();
        expect(rest.calls).toEqual([]);
        // The same with only a trading key.
        control.deliver({ type: 'keys', read: null, trading: KEY_A });
        await expect(portfolio.positions('KXTEST-26NOV17', 0)).rejects.toThrow();
        await expect(portfolio.userDataTimestamp()).rejects.toThrow();
        expect(rest.calls).toEqual([]);
      });
    });

    // KaDesk's decision 60: the $30 cash ceiling is gone, so the gateway is given no balance read and the core reads no balance for it.
    it("gives the gateway no balance read, and reads no balance at build or at an order's checks (KaDesk's decision 60)", () => {
      const rest = portfolioRest();
      beginWith(rest.client);
      init();
      control.deliver({ type: 'keys', read: KEY_A, trading: null });
      expect('balance' in fakeGateway.builds[0]!).toBe(false);
      expect(rest.calls).toEqual([]);
    });

    describe('the latest fill (`lastFillMs`)', () => {
      it('is undefined before any fill', () => {
        begin();
        init();
        expect(fakeGateway.builds[0]!.lastFillMs()).toBeUndefined();
        // and its two constants: Kalshi's time trusted within 60 s of the clock, a feed gap put 5 s past it
        expect(FILL_TIME_TRUST_MS).toBe(60_000);
        expect(FEED_GAP_FLOOR_MS).toBe(5_000);
      });

      // The machine's clock is fixed, so each value below is exact.
      const NOW = 1_700_000_000_000;
      let clock: { mockReturnValue(value: number): unknown; mockRestore(): void };
      beforeEach(() => {
        clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      });
      afterEach(() => {
        clock.mockRestore();
      });
      const orderAt = (fillCount: unknown, lastUpdatedTsMs?: unknown) => ({
        kind: 'order',
        order: { orderId: 'K-1', status: 'executed', fillCount, ...(lastUpdatedTsMs === undefined ? {} : { lastUpdatedTsMs }) },
      });

      it("is the time of the fill the private feed delivered, Kalshi's time as given, when it is within 60 s of the machine's clock", () => {
        begin();
        init();
        emitAll(fillAt(NOW - 10_123));
        expect(fakeGateway.builds[0]!.lastFillMs()).toBe(NOW - 10_123);
      });

      it("takes a fill's time at 60 s from the machine's clock, either side, and the machine's now at 60 s and 1 ms", () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(fillAt(NOW - FILL_TIME_TRUST_MS));
        expect(last()).toBe(NOW - FILL_TIME_TRUST_MS);
        emitAll(fillAt(NOW - FILL_TIME_TRUST_MS - 1)); // too early: counts as now
        expect(last()).toBe(NOW);
        emitAll(fillAt(NOW + FILL_TIME_TRUST_MS)); // the limit, kept
        expect(last()).toBe(NOW + FILL_TIME_TRUST_MS);
        clock.mockReturnValue(NOW + 120_000); // later, a time 60.001 s before the new now is too early
        emitAll(fillAt(NOW + 59_999));
        expect(last()).toBe(NOW + 120_000);
      });

      it('is the largest time: a later fill with an earlier time does not lower it, and a later time raises it', () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(fillAt(NOW - 2000));
        emitAll(fillAt(NOW - 4000));
        expect(last()).toBe(NOW - 2000);
        emitAll(fillAt(NOW - 2000));
        expect(last()).toBe(NOW - 2000);
        emitAll(fillAt(NOW - 1000));
        expect(last()).toBe(NOW - 1000);
      });

      it.each([
        ['NaN', Number.NaN],
        ['Infinity', Number.POSITIVE_INFINITY],
        ['-Infinity', Number.NEGATIVE_INFINITY],
        ['a string', String(NOW - 5000)],
        ['null', null],
        ['nothing', undefined],
        ['a time far in the past', 1000],
        ['a time an hour ahead', NOW + 3_600_000],
      ])("counts a fill whose time is %s as the machine's now", (_name, bad) => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(fillAt(bad));
        expect(last()).toBe(NOW);
      });

      it("keeps the floor when a bad time counts as a now that is earlier than a time already kept", () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(fillAt(NOW + 30_000)); // ahead of the clock but within 60 s
        expect(last()).toBe(NOW + 30_000);
        emitAll(fillAt(Number.NaN)); // counts as NOW, which is lower
        emitAll(fillAt(1000));
        expect(last()).toBe(NOW + 30_000);
      });

      it("is the order update's last-updated time when the update shows a fill and the time is within 60 s of the machine's clock", () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(orderAt(1, NOW - 20_000));
        expect(last()).toBe(NOW - 20_000);
        emitAll(orderAt(3, NOW - 30_000)); // earlier: does not lower it
        expect(last()).toBe(NOW - 20_000);
        emitAll(orderAt(3, NOW - 5_000));
        expect(last()).toBe(NOW - 5_000);
      });

      it.each([
        ['absent', undefined],
        ['NaN', Number.NaN],
        ['a string', '1700000000000'],
        ['null', null],
        ['far in the past', 5000],
        ['an hour ahead', NOW + 3_600_000],
      ])("counts an order update's last-updated time that is %s as the machine's now when the update shows a fill", (_name, bad) => {
        begin();
        init();
        emitAll(orderAt(2, bad));
        expect(fakeGateway.builds[0]!.lastFillMs()).toBe(NOW);
      });

      it('is not changed by an order update with no fill, whatever its last-updated time', () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(orderAt(0, NOW - 1000));
        emitAll(orderAt(0));
        emitAll({ kind: 'order', order: { orderId: 'K-1', status: 'resting', lastUpdatedTsMs: NOW - 1000 } }); // no fill count at all
        expect(last()).toBeUndefined();
        emitAll(fillAt(NOW - 3000));
        emitAll(orderAt(0, NOW - 500));
        expect(last()).toBe(NOW - 3000);
      });

      it.each([
        ['a stream start', { kind: 'stream-start', channel: 'fill' }],
        ['a stream start of no channel', { kind: 'stream-start' }],
        ['a missed message of the fill channel', { kind: 'missed', channel: 'fill', why: 'unreadable' }],
        ['a missed message of the order channel', { kind: 'missed', channel: 'order', why: 'unreadable' }],
        ['a missed message of no channel', { kind: 'missed', why: 'unreadable' }],
        ['a change of the feed state', { kind: 'state', state: 'live' }],
      ])("raises it to the machine's now plus 5 s at %s", (_name, e) => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(e);
        expect(last()).toBe(NOW + FEED_GAP_FLOOR_MS);
        clock.mockReturnValue(NOW + 10_000); // a later gap raises it again
        emitAll(e);
        expect(last()).toBe(NOW + 10_000 + FEED_GAP_FLOOR_MS);
      });

      it('does not lower a floor that a gap raised: a fill before it, and a gap at an earlier clock, leave it', () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll({ kind: 'state', state: 'live' });
        expect(last()).toBe(NOW + FEED_GAP_FLOOR_MS);
        emitAll(fillAt(NOW - 1000));
        emitAll(orderAt(1, NOW - 1000));
        clock.mockReturnValue(NOW - 30_000);
        emitAll({ kind: 'missed', channel: 'fill' });
        expect(last()).toBe(NOW + FEED_GAP_FLOOR_MS);
      });

      it('is raised by a fill after a gap only when the fill is later than the gap floor', () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll({ kind: 'stream-start', channel: 'fill' });
        emitAll(fillAt(NOW + 4000));
        expect(last()).toBe(NOW + FEED_GAP_FLOOR_MS);
        emitAll(fillAt(NOW + 6000));
        expect(last()).toBe(NOW + 6000);
      });

      it('is not changed by a group update or any other private event', () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        for (const e of [
          { kind: 'group', update: { eventType: 'triggered', orderGroupId: 'G'.repeat(8), tsMs: NOW } },
          { kind: 'positions', positions: [] },
          { kind: 'something-else' },
        ]) emitAll(e);
        expect(last()).toBeUndefined();
        emitAll(fillAt(NOW - 1000));
        emitAll({ kind: 'group', update: { eventType: 'triggered', orderGroupId: 'G'.repeat(8), tsMs: NOW + 9000 } });
        expect(last()).toBe(NOW - 1000);
      });

      it('throws, and main is told in a fixed phrase, when its listener could not be registered', () => {
        fakeLive.privateListenFailsFrom = 2; // the ledger's and the order group keeper's listeners register; the fill-time listener's does not
        begin();
        init();
        expect(fakeLive.privateListeners).toHaveLength(2);
        expect(diagnostics().filter((d) => d === 'gateway: could not listen to the private feed for fills; orders are refused')).toHaveLength(1);
        expect(JSON.stringify([logs, control.posted])).not.toContain('listen failed');
        expect(fakeGateway.builds).toHaveLength(1); // the gateway is still built: it refuses, rather than guess
        expect(() => fakeGateway.builds[0]!.lastFillMs()).toThrow();
        emitAll(fillAt(Date.now()));
        emitAll({ kind: 'stream-start', channel: 'fill' });
        expect(() => fakeGateway.builds[0]!.lastFillMs()).toThrow(); // and a fill or a gap heard by the others changes nothing
        expect(exit).not.toHaveBeenCalled();
      });

      it('throws too when no private listener can be registered at all, and the core goes on', () => {
        fakeLive.throwOnPrivateListen = true;
        begin();
        init();
        expect(diagnostics()).toContain('gateway: could not listen to the private feed for fills; orders are refused');
        expect(() => fakeGateway.builds[0]!.lastFillMs()).toThrow();
        expect(exit).not.toHaveBeenCalled();
      });
    });
  });

  // The gateway's exchange status, netting setting and clock (step 9c-i, KaDesk's decision 40; docs/order-entry.md checks 5 to 7).
  describe('its exchange status, netting setting and clock (step 9c-i)', () => {
    const pemText = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const KEY_A = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-000A', pem: pemText() };
    const KEY_B = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-000B', pem: pemText() };
    const STATUS = { sentinel: 'the exchange status' };
    const ON_LINE = 'gateway: netting is on for the trading account on a shard, or not listed: no order goes in an event it holds no position in there';
    const OFF_LINE = 'gateway: netting is off for the trading account';
    type Entry = { subaccount: number; enabled: boolean; exchangeIndex: number | null };
    const entry = (subaccount: number, enabled: boolean, exchangeIndex: number | null = null): Entry => ({ subaccount, enabled, exchangeIndex });
    /**
     * A REST client that records each call as `[method, ...arguments]`; `entries` is what the netting read answers, read at each call. The pause marker's
     * own reads (the background priority, step 9c-iii) are kept apart in `background`, so `calls` holds only what the gateway asked for.
     */
    const nettingRest = (entries: () => Entry[] = () => []) => {
      const calls: unknown[][] = [];
      const background: unknown[][] = [];
      const client = {
        exchangeStatus: async (...args: unknown[]) => {
          (args[0] === Priority.Background ? background : calls).push(['exchangeStatus', ...args]);
          return STATUS;
        },
        nettingConfigs: async (...args: unknown[]) => {
          calls.push(['nettingConfigs', ...args]);
          return entries();
        },
      };
      return { client, calls, background };
    };
    const beginWith = (client: unknown): void => begin({ createKalshiRest: () => ({ client: client as never, limiter: REST_LIMITER as never }) });
    const nettingLines = (): string[] => diagnostics().filter((d) => d.startsWith('gateway: netting'));
    const REAL_URL = 'https://external-api.kalshi.com/trade-api/v2/x';
    const GET = { method: 'GET', headers: {}, redirect: 'error' } as never;
    /** An answer carrying a `Date` header of the PC's present time (the real transport's `fetch`, replaced, gives it). */
    const answerWithDate = (): Response => new Response('{}', { headers: { date: new Date().toUTCString() } });

    it("reads the REST client's exchange status, at the order path's priority, at each call", async () => {
      const rest = nettingRest();
      beginWith(rest.client);
      init();
      const o = fakeGateway.builds[0]!;
      expect(rest.calls).toEqual([]); // nothing is read at build
      expect(await o.exchangeStatus()).toBe(STATUS);
      expect(await o.exchangeStatus()).toBe(STATUS);
      expect(rest.calls).toEqual([['exchangeStatus', Priority.Orders], ['exchangeStatus', Priority.Orders]]);
    });

    describe("the netting setting (`netting`: the primary account's entries)", () => {
      it("reads the primary account's netting configs with the read key, at the order path's priority", async () => {
        const rest = nettingRest(() => [entry(0, true)]);
        beginWith(rest.client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        await fakeGateway.builds[0]!.netting(0);
        expect(rest.calls).toHaveLength(1);
        const [method, auth, priority] = rest.calls[0]! as [string, { keyId: string }, unknown];
        expect(method).toBe('nettingConfigs');
        expect(auth.keyId).toBe(KEY_A.keyId);
        expect(priority).toBe(Priority.Orders);
      });

      it("answers for the subaccount it is given: only that account's entries, and the line says the trading account", async () => {
        const entries = [entry(0, false, 0), entry(7, true, 1), entry(9, false, 2)];
        beginWith(nettingRest(() => entries).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const o = fakeGateway.builds[0]!;
        expect(await o.netting(7)).toEqual([{ exchangeIndex: 1, enabled: true }]);
        expect(nettingLines()).toEqual([ON_LINE]);
        expect(await o.netting(9)).toEqual([{ exchangeIndex: 2, enabled: false }]);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE]);
        expect(await o.netting(0)).toEqual([{ exchangeIndex: 0, enabled: false }]);
        expect(await o.netting(8)).toEqual([]); // not listed
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE, ON_LINE]);
        expect(JSON.stringify(nettingLines())).not.toContain('primary');
      });

      it('takes the read key at each call: a replaced key is used at once, and a cleared one is not', async () => {
        const rest = nettingRest(() => [entry(0, true)]);
        beginWith(rest.client);
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        await o.netting(0);
        control.deliver({ type: 'keys', read: KEY_B, trading: null });
        await o.netting(0);
        expect(rest.calls.map((c) => (c[1] as { keyId: string }).keyId)).toEqual([KEY_A.keyId, KEY_B.keyId]);
        control.deliver({ type: 'keys', read: null, trading: null });
        await expect(o.netting(0)).rejects.toThrow();
        expect(rest.calls).toHaveLength(2);
      });

      it('rejects, without calling the REST client or saying anything, when there is no read key', async () => {
        const rest = nettingRest(() => [entry(0, true)]);
        beginWith(rest.client);
        init();
        const o = fakeGateway.builds[0]!;
        await expect(o.netting(0)).rejects.toThrow();
        control.deliver({ type: 'keys', read: null, trading: KEY_A }); // only a trading key
        await expect(o.netting(0)).rejects.toThrow();
        expect(rest.calls).toEqual([]);
        expect(nettingLines()).toEqual([]);
      });

      it.each([
        ['the primary account on', [entry(0, true)], [{ exchangeIndex: null, enabled: true }], ON_LINE],
        ['the primary account off', [entry(0, false)], [{ exchangeIndex: null, enabled: false }], OFF_LINE],
        ['no entries (not listed)', [], [], ON_LINE],
        [
          'the primary account off and subaccount 1 on (a subaccount is not passed on, and does not count)',
          [entry(0, false), entry(1, true)],
          [{ exchangeIndex: null, enabled: false }],
          OFF_LINE,
        ],
        ['no entry for the primary account, only subaccount 1 off (not listed)', [entry(1, false)], [], ON_LINE],
        [
          'the primary account off and on (any primary entry on makes the line "on")',
          [entry(0, false), entry(0, true)],
          [{ exchangeIndex: null, enabled: false }, { exchangeIndex: null, enabled: true }],
          ON_LINE,
        ],
        [
          'the primary account on and off (the order kept)',
          [entry(0, true), entry(0, false)],
          [{ exchangeIndex: null, enabled: true }, { exchangeIndex: null, enabled: false }],
          ON_LINE,
        ],
        [
          'the primary account off on shard 0 and on on shard 1 (their shards passed on)',
          [entry(0, false, 0), entry(0, true, 1)],
          [{ exchangeIndex: 0, enabled: false }, { exchangeIndex: 1, enabled: true }],
          ON_LINE,
        ],
        [
          'the primary account off on both shards',
          [entry(0, false, 0), entry(0, false, 1)],
          [{ exchangeIndex: 0, enabled: false }, { exchangeIndex: 1, enabled: false }],
          OFF_LINE,
        ],
        [
          'the primary account off on shard 3 and subaccount 2 on, on shard 3',
          [entry(2, true, 3), entry(0, false, 3)],
          [{ exchangeIndex: 3, enabled: false }],
          OFF_LINE,
        ],
      ] as [string, Entry[], { exchangeIndex: number | null; enabled: boolean }[], string][])('answers for %s', async (_name, entries, expected, line) => {
        beginWith(nettingRest(() => entries).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        expect(await fakeGateway.builds[0]!.netting(0)).toEqual(expected);
        expect(nettingLines()).toEqual([line]);
      });

      it("passes on only an entry's shard and whether it is on: nothing else of it", async () => {
        beginWith(nettingRest(() => [entry(0, true, 2)]).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const got = await fakeGateway.builds[0]!.netting(0);
        expect(got).toHaveLength(1);
        expect(Object.keys(got[0]!).sort()).toEqual(['enabled', 'exchangeIndex']);
      });

      it('passes on a failed read as a rejection, and says nothing', async () => {
        const client = { nettingConfigs: async () => { throw new Error('netting read failed for KXSECRET-1'); } };
        beginWith(client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        await expect(fakeGateway.builds[0]!.netting(0)).rejects.toThrow();
        expect(nettingLines()).toEqual([]);
      });

      it('tells main on the first read, then again only when the value changes', async () => {
        let entries: Entry[] = [entry(0, true)];
        beginWith(nettingRest(() => entries).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const o = fakeGateway.builds[0]!;
        expect(nettingLines()).toEqual([]); // not before the first read
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE]);
        await o.netting(0);
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE]); // the same value: not told again
        entries = [entry(0, false)];
        expect(await o.netting(0)).toEqual([{ exchangeIndex: null, enabled: false }]);
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE]);
        entries = []; // not listed counts as on: a change from off
        expect(await o.netting(0)).toEqual([]);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE, ON_LINE]);
      });

      it('tells main again only when the line changes, not when the entries do: [] then [primary off] then [primary off, primary on]', async () => {
        let entries: Entry[] = [];
        beginWith(nettingRest(() => entries).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const o = fakeGateway.builds[0]!;
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE]); // [] : on or not listed
        entries = [entry(0, false)];
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE]); // [primary off]: off
        entries = [entry(0, false), entry(0, false, 1)];
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE]); // still off: not told again
        entries = [entry(0, false), entry(0, true, 1)];
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE, ON_LINE]); // [primary off, primary on]: on
        entries = [entry(0, true), entry(0, true, 1), entry(1, false)];
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE, ON_LINE]); // still on
      });

      it('begins with off when the first read is off, and says it once', async () => {
        beginWith(nettingRest(() => [entry(0, false)]).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const o = fakeGateway.builds[0]!;
        await o.netting(0);
        await o.netting(0);
        expect(nettingLines()).toEqual([OFF_LINE]);
      });

      it('does not count a subaccount-only change as a change of the line', async () => {
        let entries: Entry[] = [entry(0, true), entry(1, true)];
        beginWith(nettingRest(() => entries).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const o = fakeGateway.builds[0]!;
        await o.netting(0);
        entries = [entry(0, true), entry(1, false)];
        await o.netting(0);
        entries = [entry(1, false)];
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE]);
      });

      it('says nothing for a read that fails between two that agree, and then does not repeat the line', async () => {
        let fail = false;
        const client = {
          nettingConfigs: async () => {
            if (fail) throw new Error('down');
            return [entry(0, false)];
          },
        };
        beginWith(client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const o = fakeGateway.builds[0]!;
        await o.netting(0);
        fail = true;
        await expect(o.netting(0)).rejects.toThrow();
        fail = false;
        await o.netting(0);
        expect(nettingLines()).toEqual([OFF_LINE]);
      });

      it('tells it as a fixed line, carrying nothing of the answer', async () => {
        beginWith(nettingRest(() => [{ subaccount: 0, enabled: false, exchangeIndex: 987654 }]).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        await fakeGateway.builds[0]!.netting(0);
        expect(JSON.stringify([logs, control.posted])).not.toContain('987654');
        expect(JSON.stringify([logs, control.posted])).not.toContain(KEY_A.keyId);
      });
    });

    describe("the clock (Kalshi's offset)", () => {
      let realFetch: ReturnType<typeof vi.spyOn>;
      beforeEach(() => {
        realFetch = vi.spyOn(globalThis, 'fetch');
      });
      afterEach(() => {
        realFetch.mockRestore();
      });

      it('is one object for the gateway and the REST client, which is given it in a real run', () => {
        begin();
        init();
        const given = fakeCatalog.restCalls[0]!;
        const clock = fakeGateway.builds[0]!.clock;
        expect(clock).toBeInstanceOf(ClockOffset);
        expect((given as { clock?: unknown }).clock).toBe(clock);
        expect(clock.offsetMs()).toBeUndefined(); // not measured before an answer
      });

      it("is fed by the order client's answers in a real run: an answer with a `date` header gives an offset", async () => {
        const answer = answerWithDate();
        realFetch.mockResolvedValue(answer);
        begin();
        init();
        const clock = fakeGateway.builds[0]!.clock;
        expect(clock.offsetMs()).toBeUndefined();
        expect(await fakeOrders.clients[0]!.fetch(REAL_URL, GET)).toBe(answer); // the answer is passed on as it is
        expect(realFetch).toHaveBeenCalledTimes(1);
        expect(clock.offsetMs()).toBeDefined();
        expect(Number.isFinite(clock.offsetMs())).toBe(true);
        expect(Math.abs(clock.offsetMs()!)).toBeLessThan(5_000); // the PC's own time was in the header, to within its second
        expect((fakeCatalog.restCalls[0] as { clock?: unknown }).clock).toBe(clock); // the REST client's clock is the same one
      });

      it('gives no offset from an answer with no `date` header, which is passed on all the same', async () => {
        const answer = new Response('{}');
        answer.headers.delete('date');
        realFetch.mockResolvedValue(answer);
        begin();
        init();
        expect(await fakeOrders.clients[0]!.fetch(REAL_URL, GET)).toBe(answer);
        expect(fakeGateway.builds[0]!.clock.offsetMs()).toBeUndefined();
      });

      it("is not fed by the order client in a simulated run, where the client's fetch is the simulated Kalshi's, and the REST client is given no clock", async () => {
        const simAnswer = { headers: { get: (name: string) => (name === 'date' ? new Date().toUTCString() : null) } };
        const sim = { environment: 'production', fetch: vi.fn(async () => simAnswer) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        const observe = vi.spyOn(ClockOffset.prototype, 'observe');
        try {
          begin();
          init({ synthetic: true });
          await until(() => fakeOrders.clients.length === 1 && fakeCatalog.restCalls.length === 1, 'the order client and the REST client');
          expect(await fakeOrders.clients[0]!.fetch(REAL_URL, GET)).toBe(simAnswer);
          expect(sim.fetch).toHaveBeenCalledTimes(1);
          expect(realFetch).not.toHaveBeenCalled();
          expect(observe).not.toHaveBeenCalled();
          expect('clock' in fakeCatalog.restCalls[0]!).toBe(false);
          expect(fakeGateway.builds).toEqual([]); // and no gateway in a simulated run
        } finally {
          observe.mockRestore();
        }
      });
    });

    // The order path's REST answers are recorded in the private raw file (step 10b, KaDesk's decision 48 point 6): the order client's fetch is wrapped outermost with
    // `recordingFetch`, the REST client is given `recordRest`, and both reach the live module, looked up at each line. A request header never reaches a line.
    describe("the order path's REST answers recorded (step 10b)", () => {
      let realFetch: ReturnType<typeof vi.spyOn>;
      beforeEach(() => {
        realFetch = vi.spyOn(globalThis, 'fetch');
      });
      afterEach(() => {
        realFetch.mockRestore();
      });
      const signed = {
        'KALSHI-ACCESS-KEY': 'KEYID-SECRET-0001',
        'KALSHI-ACCESS-SIGNATURE': 'SIGNATURE-LIKE-SECRET==',
        'KALSHI-ACCESS-TIMESTAMP': '1763600000000',
        'Content-Type': 'application/json',
      };
      const BODY = '{"ticker":"KXTEST-1","side":"yes","count":1}';
      const POST = { method: 'POST', headers: signed, body: BODY, redirect: 'error' } as never;
      const line: RestLine = { atMs: 1_763_600_000_000, method: 'GET', path: '/trade-api/v2/portfolio/positions', status: 200, m: '{}', ms: 12 };

      it("gives the live module an order-client request's method, path, body and status, and the caller still gets the answer", async () => {
        realFetch.mockResolvedValue(new Response('{"order":{"order_id":"o-1"}}', { status: 201 }));
        begin();
        init();
        const answer = (await fakeOrders.clients[0]!.fetch(`${REAL_URL}/portfolio/orders`, POST)) as Response;
        expect(answer.status).toBe(201);
        expect(await answer.text()).toBe('{"order":{"order_id":"o-1"}}');
        expect(fakeLive.restLines).toHaveLength(1);
        expect(fakeLive.restLines[0]).toMatchObject({ method: 'POST', path: '/trade-api/v2/x/portfolio/orders', req: BODY, status: 201, m: '{"order":{"order_id":"o-1"}}' });
      });

      it('puts no request header value on a line, a signature-like stand-in included', async () => {
        realFetch.mockResolvedValue(new Response('{}', { status: 200 }));
        begin();
        init();
        await fakeOrders.clients[0]!.fetch(REAL_URL, POST);
        expect(fakeLive.restLines).toHaveLength(1);
        const said = JSON.stringify([fakeLive.restLines, logs, control.posted]);
        for (const value of Object.values(signed)) expect(said).not.toContain(value);
        expect(said).not.toContain('KALSHI-ACCESS');
      });

      it('records nothing in a simulated run, where the fetch is the simulated Kalshi\'s, and the caller still gets its answer', async () => {
        const simAnswer = new Response('{}', { status: 200 });
        const sim = { environment: 'production', fetch: vi.fn(async () => simAnswer) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        begin();
        init({ synthetic: true });
        await until(() => fakeOrders.clients.length === 1, 'the order client');
        expect(await fakeOrders.clients[0]!.fetch(REAL_URL, GET)).toBe(simAnswer);
        expect(sim.fetch).toHaveBeenCalledTimes(1);
        expect(realFetch).not.toHaveBeenCalled();
        expect(fakeLive.restLines).toEqual([]);
      });

      it('drops a line when the live module does not exist, without a throw, and the caller still gets the answer', async () => {
        realFetch.mockResolvedValue(new Response('{}', { status: 200 }));
        fakeLive.failStart = true; // the live module could not start: `live` stays undefined
        begin();
        init();
        expect(fakeOrders.clients).toHaveLength(1);
        const answer = (await fakeOrders.clients[0]!.fetch(REAL_URL, GET)) as Response;
        expect(answer.status).toBe(200);
        expect(fakeLive.restLines).toEqual([]);
      });

      it('gives the REST client `recordRest`, which reaches the live module', () => {
        begin();
        init();
        const given = fakeCatalog.restCalls[0] as { recordRest?: (l: RestLine) => void };
        expect(typeof given.recordRest).toBe('function');
        given.recordRest!(line);
        expect(fakeLive.restLines).toEqual([line]);
      });

      it('gives the REST client `recordRest` in a simulated run too', async () => {
        const sim = { environment: 'production', fetch: vi.fn(async () => new Response('{}')) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        begin();
        init({ synthetic: true });
        await until(() => fakeCatalog.restCalls.length === 1, 'the REST client');
        const given = fakeCatalog.restCalls[0] as { recordRest?: (l: RestLine) => void };
        expect(typeof given.recordRest).toBe('function');
        given.recordRest!(line);
        expect(fakeLive.restLines).toEqual([line]);
      });

      it("drops the REST client's line, without a throw, when the live module does not exist", () => {
        fakeLive.failStart = true;
        begin();
        init();
        const given = fakeCatalog.restCalls[0] as { recordRest?: (l: RestLine) => void };
        expect(() => given.recordRest!(line)).not.toThrow();
        expect(fakeLive.restLines).toEqual([]);
      });
    });

    // The window's subscription messages are recorded as `page` lines in the private raw file (KaDesk's decision 66 point 1): each data channel is given `onPageSubscription`, which gives the
    // live module the JSON text of the message the channel took in. Nothing in a simulated run.
    describe("the window's subscription messages recorded (KaDesk's decision 66)", () => {
      const LIVE = { type: 'live-subscribe', id: 1, ticker: 'KXTEST', periodMinutes: 60, book: false };

      it('gives the live module the text of each subscription message, in order, and none of the other messages', async () => {
        begin();
        init();
        const port = attach();
        port.send(LIVE);
        port.send({ type: 'account-subscribe', id: 2 });
        port.send({ type: 'status-subscribe', id: 3 });
        port.send({ type: 'search', id: 4, text: 'KX', limit: 5 });
        port.send({ type: 'live-unsubscribe', id: 1 });
        expect(fakeLive.pageLines.map((l) => JSON.parse(l))).toEqual([LIVE, { type: 'account-subscribe', id: 2 }, { type: 'live-unsubscribe', id: 1 }]);
      });

      it('records the message a channel took in, and not a message it refused', async () => {
        begin();
        init();
        const port = attach();
        port.send({ type: 'live-subscribe', id: 5, ticker: 'KXTEST', periodMinutes: 60 }); // no `book`: refused by the protocol
        port.send({ type: 'no-such-type', id: 6 });
        port.send('not an object');
        port.send({ type: 'account-subscribe', id: 7 });
        expect(fakeLive.pageLines.map((l) => JSON.parse(l))).toEqual([{ type: 'account-subscribe', id: 7 }]);
      });

      it("records through the live module of a page that reloaded: a new port's channel too", async () => {
        begin();
        init();
        const first = attach();
        first.send({ type: 'account-subscribe', id: 1 });
        const second = attach();
        second.send({ type: 'account-subscribe', id: 2 });
        expect(fakeLive.pageLines.map((l) => (JSON.parse(l) as { id: number }).id)).toEqual([1, 2]);
      });

      it('records nothing in a simulated run, and the page still gets its answer', async () => {
        const sim = { environment: 'production', fetch: vi.fn(async () => new Response('{}')) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        begin();
        init({ synthetic: true });
        const port = attach();
        port.send({ type: 'account-subscribe', id: 1 });
        expect((await port.reply(1)).type).toBe('error');
        expect(fakeLive.pageLines).toEqual([]);
      });

      it('records nothing when the live module does not exist, without a throw, and the page still gets its answer', async () => {
        fakeLive.failStart = true;
        begin();
        init();
        const port = attach();
        port.send(LIVE);
        expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'live data is not available' });
        expect(fakeLive.pageLines).toEqual([]);
      });

      it("never lets the live module's failure reach the channel: the message is still handled, and the failure's text is not logged", () => {
        fakeLive.throwOnPage = true;
        begin();
        init();
        const port = attach();
        expect(() => port.send(LIVE)).not.toThrow();
        expect(fakeLive.hubSubscribes).toEqual([1]); // handled as before
        expect(JSON.stringify([logs, control.posted])).not.toContain('SECRET');
      });
    });

    // Main and the feeds sign with Kalshi's time too (step 9c-i, second part; KaDesk's decision 40 point 2). The PC's clock is held (Date only), so each
    // answer's sample is exact: the offset is Kalshi's `Date` header + 500 ms, less the PC's time at the middle of the request.
    describe("the clock told to main, and the time requests are signed with (step 9c-i, second part)", () => {
      const T0 = Date.UTC(2026, 10, 19, 12, 0, 0, 0);
      let realFetch: ReturnType<typeof vi.spyOn>;
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] }); // before the core starts: its clock reads `Date.now` when it is made
        vi.setSystemTime(T0);
        realFetch = vi.spyOn(globalThis, 'fetch');
      });
      afterEach(() => {
        realFetch.mockRestore();
        vi.useRealTimers();
      });
      const offsetsTold = (): unknown[] => control.posted.filter((m) => m.type === 'clock-offset').map((m) => (m as { offsetMs: number }).offsetMs);
      const orderFetch = (): ((url: string, init: never) => Promise<unknown>) => fakeOrders.clients[0]!.fetch as never;
      /** One answer through the order client's measured fetch: the PC's time was `pcMs` when it was sent and `pcMs + tookMs` when it came back, and the answer's `Date` header names `kalshiMs`. */
      const answer = async (kalshiMs: number, pcMs: number, tookMs = 0): Promise<void> => {
        vi.setSystemTime(pcMs);
        realFetch.mockImplementationOnce(async () => {
          vi.setSystemTime(pcMs + tookMs);
          return new Response('{}', { headers: { date: new Date(kalshiMs).toUTCString() } });
        });
        await orderFetch()(REAL_URL, GET);
      };

      it('says nothing before an answer has been counted', () => {
        begin();
        init();
        expect(offsetsTold()).toEqual([]);
        expect(fakeGateway.builds[0]!.clock.offsetMs()).toBeUndefined();
      });

      it("tells main the offset once, on the first answer with a `date` header: Kalshi's time less the PC's", async () => {
        begin();
        init();
        await answer(T0 + 3_000, T0); // Kalshi 3 s ahead: the header's second, taken at its middle, less the PC's time
        expect(offsetsTold()).toEqual([3_500]);
        expect(control.posted.filter((m) => m.type === 'clock-offset')).toEqual([{ type: 'clock-offset', offsetMs: 3_500 }]);
      });

      it('tells main the offset rounded to a whole millisecond', async () => {
        begin();
        init();
        await answer(T0 + 3_000, T0, 1); // the request's middle is T0 + 0.5 ms: the sample is 3499.5
        expect(fakeGateway.builds[0]!.clock.offsetMs()).toBe(3_499.5);
        expect(offsetsTold()).toEqual([3_500]);
      });

      it('tells main a negative offset too (the PC is ahead)', async () => {
        begin();
        init();
        await answer(T0 - 2_000, T0);
        expect(offsetsTold()).toEqual([-1_500]);
      });

      it('is told by an answer of the REST client\'s own fetch the same way: both feed the one clock', async () => {
        begin();
        init();
        const clock = fakeGateway.builds[0]!.clock as ClockOffset; // the gateway's view of it is narrower; it is the core's one ClockOffset
        expect((fakeCatalog.restCalls[0] as { clock?: unknown }).clock).toBe(clock); // the REST client measures into the same clock the core tells main from
        clock.observe(new Date(T0 + 1_000).toUTCString(), T0, T0); // what the REST client's measured fetch does with an answer
        expect(offsetsTold()).toEqual([1_500]);
      });

      it('says nothing for an answer with no `date` header', async () => {
        begin();
        init();
        realFetch.mockResolvedValueOnce(new Response('{}'));
        await orderFetch()(REAL_URL, GET);
        expect(offsetsTold()).toEqual([]);
      });

      it('does not tell the same offset again from further answers that agree', async () => {
        begin();
        init();
        await answer(T0 + 3_000, T0);
        await answer(T0 + 3_000, T0);
        await answer(T0 + 3_000, T0);
        expect(offsetsTold()).toEqual([3_500]);
      });

      it('tells it again only when it has moved by 250 ms or more from the last one told', async () => {
        begin();
        init();
        await answer(T0 + 3_000, T0); // 3500: told
        expect(offsetsTold()).toEqual([3_500]);
        await answer(T0 + 3_000, T0 + 100); // 3400: samples 3500 3400, median 3450
        await answer(T0 + 3_000, T0 + 300); // 3200: median 3400
        await answer(T0 + 3_000, T0 + 600); // 2900: median 3300 (200 from the figure told)
        expect(fakeGateway.builds[0]!.clock.offsetMs()).toBe(3_300);
        expect(offsetsTold()).toEqual([3_500]); // not 250 yet
        await answer(T0 + 3_000, T0 + 900); // 2600: median 3200 (300 from the figure told)
        expect(fakeGateway.builds[0]!.clock.offsetMs()).toBe(3_200);
        expect(offsetsTold()).toEqual([3_500, 3_200]);
        await answer(T0 + 3_000, T0 + 900); // 2600 again: median 3050, 150 from the 3200 told
        expect(offsetsTold()).toEqual([3_500, 3_200]);
      });

      it('tells it when it has moved by exactly 250 ms', async () => {
        begin();
        init();
        await answer(T0 + 3_000, T0); // 3500
        await answer(T0 + 3_000, T0 + 500); // 3000: median of 3500 and 3000 is 3250, exactly 250 from 3500
        expect(offsetsTold()).toEqual([3_500, 3_250]);
      });

      it("takes the received time when the headers come, before the body is read: the recording is outside `measuring` for the order client", async () => {
        begin();
        init();
        let release!: () => void;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            release = () => {
              c.enqueue(new TextEncoder().encode('{"late":true}'));
              c.close();
            };
          },
        });
        realFetch.mockResolvedValueOnce(new Response(body, { headers: { date: new Date(T0 + 3_000).toUTCString() } })); // the headers come at T0, the PC's time when it was sent
        const pending = orderFetch()(REAL_URL, GET);
        await new Promise((r) => setImmediate(r)); // the answer's headers are in; its body is not
        expect(offsetsTold()).toEqual([3_500]); // counted now, not after the body (a recording inside `measuring` would hold the answer back until it is read)
        expect(fakeLive.restLines).toEqual([]); // nothing recorded before the text is read
        vi.setSystemTime(T0 + 1_500); // the body takes 1.5 s
        release();
        const got = (await pending) as Response;
        expect(offsetsTold()).toEqual([3_500]); // not moved by the late body (received at T0 + 1500 would give 2750)
        expect(fakeGateway.builds[0]!.clock.offsetMs()).toBe(3_500);
        expect(await got.text()).toBe('{"late":true}');
        expect(fakeLive.restLines).toHaveLength(1);
        expect(fakeLive.restLines[0]).toMatchObject({ method: 'GET', status: 200, m: '{"late":true}', ms: 1_500 });
      });

      it('measures from the order client in a real run, and not at all in a simulated run', async () => {
        const simAnswer = { headers: { get: (name: string) => (name === 'date' ? new Date(T0 + 9_000).toUTCString() : null) } };
        const sim = { environment: 'production', fetch: vi.fn(async () => simAnswer) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        begin();
        init({ synthetic: true });
        await until(() => fakeOrders.clients.length === 1, 'the order client');
        expect(await orderFetch()(REAL_URL, GET)).toBe(simAnswer);
        expect(offsetsTold()).toEqual([]);
      });

      it("gives the order client a `now` that is Kalshi's time once an answer is counted, and the PC's before it (real run)", async () => {
        begin();
        init();
        const given = fakeOrders.clients[0]! as { now?: () => number };
        expect(typeof given.now).toBe('function');
        vi.setSystemTime(T0 + 10_000);
        expect(given.now!()).toBe(T0 + 10_000); // no sample yet: the PC's time
        await answer(T0 + 3_000, T0); // offset 3500
        vi.setSystemTime(T0 + 20_000);
        expect(given.now!()).toBe(T0 + 20_000 + 3_500); // Kalshi's time now: it follows the PC's clock, with the offset
        vi.setSystemTime(T0 + 20_250);
        expect(given.now!()).toBe(T0 + 20_250 + 3_500);
      });

      it("gives the order client's `now` the same clock the offset is told from: it follows a move of the offset", async () => {
        begin();
        init();
        const given = fakeOrders.clients[0]! as { now?: () => number };
        await answer(T0 + 3_000, T0); // 3500
        await answer(T0 + 6_000, T0); // 6500: samples 3500 6500, median 5000
        vi.setSystemTime(T0 + 100);
        expect(given.now!()).toBe(T0 + 100 + 5_000);
      });

      it('gives the order client no `now` at all in a simulated run (the default applies)', async () => {
        const sim = { environment: 'production', fetch: vi.fn(async () => ({})) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        begin();
        init({ synthetic: true });
        await until(() => fakeOrders.clients.length === 1, 'the order client');
        expect('now' in fakeOrders.clients[0]!).toBe(false);
      });

      it('gives the order client a `now` in a production run too', () => {
        begin();
        init({ environment: 'production' });
        expect(typeof (fakeOrders.clients[0]! as { now?: () => number }).now).toBe('function');
      });

      it("gives `startLive` a `signNow` that follows the clock: the PC's time before an answer is counted, Kalshi's after", async () => {
        begin();
        init();
        const signNow = fakeLive.started[0]!.signNow;
        expect(typeof signNow).toBe('function');
        vi.setSystemTime(T0 + 5_000);
        expect(signNow!()).toBe(T0 + 5_000);
        await answer(T0 + 3_000, T0); // 3500
        vi.setSystemTime(T0 + 30_000);
        expect(signNow!()).toBe(T0 + 30_000 + 3_500);
        expect(signNow!()).toBe(fakeOrders.clients[0]!.now!());
      });

      it('gives `startLive` none of its test seams (the replay tests set them through `deps.startLive` only: step 10c-i)', () => {
        begin();
        init();
        const options = fakeLive.started[0]! as Record<string, unknown>;
        for (const seam of ['socketFactory', 'privateFeed', 'feedSide']) expect(seam in options, seam).toBe(false);
      });

      it('gives `startLive` a `signNow` in a simulated run too, which stays at the PC\'s time', async () => {
        const sim = { environment: 'production', fetch: vi.fn(async () => ({ headers: { get: () => new Date(T0 + 9_000).toUTCString() } })) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        begin();
        init({ synthetic: true });
        const signNow = fakeLive.started[0]!.signNow;
        expect(typeof signNow).toBe('function');
        vi.setSystemTime(T0 + 7_000);
        expect(signNow!()).toBe(T0 + 7_000);
      });
    });
  });

  // The pause marker (step 9c-iii, KaDesk's decision 43 point 5): the watch built with the REST client reads Kalshi's status at the background priority every 60 s and
  // tells main `pause-status`; each read the gateway makes is handed to it too; the shutdown stops it first. `pause-watch.test.ts` checks the watch itself.
  describe('the pause marker (step 9c-iii)', () => {
    type Answer = { exchangeActive: boolean; tradingActive: boolean } | 'fail';
    /** A REST client whose exchange status answers `answer` (read at each call) and which records the priority of each read. */
    const pauseRest = (answer: () => Answer) => {
      const priorities: unknown[] = [];
      const client = {
        exchangeStatus: async (priority: unknown) => {
          priorities.push(priority);
          const a = answer();
          if (a === 'fail') throw new Error('status read failed for KXSECRET-1');
          return a;
        },
      };
      return { client, priorities };
    };
    const beginWith = (client: unknown): void => begin({ createKalshiRest: () => ({ client: client as never, limiter: REST_LIMITER as never }) });
    const tells = (): string[] => control.posted.flatMap((m) => (m.type === 'pause-status' ? [m.status] : []));
    const NONE: Answer = { exchangeActive: true, tradingActive: true };
    const TRADING: Answer = { exchangeActive: true, tradingActive: false };
    const EXCHANGE: Answer = { exchangeActive: false, tradingActive: true };
    /** A REST client whose background read (the watch's own) is held until `pending[i]` is called; interactive reads (the gateway's) answer `answer` at once. */
    const gatedRest = () => {
      const pending: ((a: Answer) => void)[] = [];
      const state = {
        answer: NONE as Answer,
        pending,
        client: {
          exchangeStatus: (priority: unknown): Promise<unknown> => {
            if (priority === Priority.Background) {
              return new Promise((resolve, reject) => {
                pending.push((a) => (a === 'fail' ? reject(new Error('status read failed for KXSECRET-1')) : resolve(a)));
              });
            }
            const a = state.answer;
            return a === 'fail' ? Promise.reject(new Error('status read failed for KXSECRET-1')) : Promise.resolve(a);
          },
        },
      };
      return state;
    };

    it.each([
      ['none', NONE],
      ['trading', TRADING],
      ['exchange', EXCHANGE],
      ['unknown', 'fail' as Answer],
    ] as [string, Answer][])("tells main `%s` from the watch's first read, which uses the background priority", async (expected, answer) => {
      const rest = pauseRest(() => answer);
      beginWith(rest.client);
      expect(tells()).toEqual([]); // nothing before init
      init();
      await until(() => tells().length > 0, 'the first pause-status');
      expect(tells()).toEqual([expected]);
      expect(rest.priorities).toEqual([Priority.Background]);
    });

    it('reads again every 60 seconds, and tells main only when the pause changes', async () => {
      vi.useFakeTimers();
      let answer: Answer = NONE;
      const rest = pauseRest(() => answer);
      beginWith(rest.client);
      init();
      await vi.advanceTimersByTimeAsync(0);
      expect(tells()).toEqual(['none']);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(rest.priorities).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(rest.priorities).toEqual([Priority.Background, Priority.Background]);
      expect(tells()).toEqual(['none']); // unchanged: not told again
      answer = EXCHANGE;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(rest.priorities).toHaveLength(3);
      expect(tells()).toEqual(['none', 'exchange']);
    });

    describe("the gateway's `exchangeStatus` option", () => {
      it('hands its read to the watch: a status that differs from the last is told to main at once', async () => {
        let answer: Answer = NONE;
        const rest = pauseRest(() => answer);
        beginWith(rest.client);
        init();
        await until(() => tells().length > 0, 'the first pause-status');
        const o = fakeGateway.builds[0]!;
        expect(await o.exchangeStatus()).toEqual(NONE);
        expect(tells()).toEqual(['none']); // the same as the last: not told again
        answer = TRADING;
        expect(await o.exchangeStatus()).toEqual(TRADING);
        expect(tells()).toEqual(['none', 'trading']); // told before the call's answer reached the caller's next step
        expect(rest.priorities).toEqual([Priority.Background, Priority.Orders, Priority.Orders]);
      });

      it('tells `unknown` when its read rejects and nothing is known yet, and still rejects with the same error', async () => {
        const gate = gatedRest();
        beginWith(gate.client);
        init();
        await until(() => gate.pending.length === 1, "the watch's own read, held");
        const o = fakeGateway.builds[0]!;
        expect(tells()).toEqual([]); // nothing known yet
        gate.answer = 'fail';
        await expect(o.exchangeStatus()).rejects.toThrow('status read failed for KXSECRET-1');
        expect(tells()).toEqual(['unknown']);
      });

      it('keeps a known pause through failed reads, and tells `unknown` at the third in a row; the read rejects each time', async () => {
        let answer: Answer = TRADING;
        const rest = pauseRest(() => answer);
        beginWith(rest.client);
        init();
        await until(() => tells().length > 0, 'the first pause-status');
        const o = fakeGateway.builds[0]!;
        answer = 'fail';
        await expect(o.exchangeStatus()).rejects.toThrow('status read failed for KXSECRET-1');
        await expect(o.exchangeStatus()).rejects.toThrow('status read failed for KXSECRET-1');
        expect(tells()).toEqual(['trading']); // two failed reads: the pause still shows
        await expect(o.exchangeStatus()).rejects.toThrow('status read failed for KXSECRET-1');
        expect(tells()).toEqual(['trading', 'unknown']);
      });

      it('returns the status object exactly as the REST client gave it, and rejects with the very same error, whatever the marker does', async () => {
        const status = { exchangeActive: true, tradingActive: true };
        const error = new Error('status read failed for KXSECRET-1');
        let next: 'ok' | 'fail' = 'ok';
        const client = { exchangeStatus: async () => (next === 'ok' ? status : Promise.reject(error)) };
        beginWith(client);
        init();
        await until(() => tells().length > 0, 'the first pause-status');
        const o = fakeGateway.builds[0]!;
        expect(await o.exchangeStatus()).toBe(status);
        next = 'fail';
        await expect(o.exchangeStatus()).rejects.toBe(error);
      });

      it("ignores the watch's own read when it answers after a newer gateway read: main keeps the gateway's status", async () => {
        const gate = gatedRest();
        beginWith(gate.client);
        init();
        await until(() => gate.pending.length === 1, "the watch's own read, held"); // it began first
        const o = fakeGateway.builds[0]!;
        gate.answer = TRADING;
        expect(await o.exchangeStatus()).toEqual(TRADING); // the gateway's read began later and answers first
        expect(tells()).toEqual(['trading']);
        gate.pending[0]!(NONE); // the watch's older read answers last, with a different status
        await new Promise((r) => setTimeout(r, 20));
        expect(tells()).toEqual(['trading']);
      });
    });

    it('stops the watch at the shutdown: no read after it', async () => {
      vi.useFakeTimers();
      const rest = pauseRest(() => NONE);
      beginWith(rest.client);
      init();
      await vi.advanceTimersByTimeAsync(0);
      expect(rest.priorities).toHaveLength(1);
      control.deliver({ type: 'shutdown' });
      await vi.advanceTimersByTimeAsync(10);
      expect(control.count('shutdown-complete')).toBe(1);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(rest.priorities).toHaveLength(1);
    });

    it('does not tell main of a gateway read that comes after the shutdown', async () => {
      const rest = pauseRest(() => NONE);
      beginWith(rest.client);
      init();
      await until(() => tells().length > 0, 'the first pause-status');
      const o = fakeGateway.builds[0]!;
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the shutdown');
      const before = tells().length;
      await o.exchangeStatus().catch(() => undefined);
      expect(tells()).toHaveLength(before);
    });

    it('builds no watch, and tells nothing, when the REST client could not be built', async () => {
      vi.useFakeTimers();
      begin({
        createKalshiRest: () => {
          throw new Error('no client for KXSECRET-1');
        },
      });
      init();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
      expect(tells()).toEqual([]);
    });
  });

  // The never-flip guard (step 9d-iii, KaDesk's decision 45 point 7): built right after the gateway, fed by the private feed's events, stopped with the gateway.
  describe('the never-flip guard (step 9d-iii)', () => {
    const NOW = 1_700_000_000_000;
    const emitAll = (e: unknown): void => {
      for (const l of fakeLive.privateListeners) void l(e as PrivateEvent);
    };
    const fill = (ticker: string, tsMs = NOW) => ({ kind: 'fill', fill: { ticker, tsMs }, raw: '{}' });
    const orderUpdate = (ticker: string, fillCount: unknown) => ({ kind: 'order', order: { orderId: 'K-1', ticker, status: 'resting', fillCount } });
    beforeEach(() => {
      fakeFlip.onStop = () => void order.push('flip stop');
    });

    it('is built once, right after the gateway, and a second init does not build another', () => {
      begin();
      expect(fakeFlip.builds).toEqual([]); // not before init
      init();
      expect(fakeFlip.builds).toHaveLength(1);
      expect(order).toEqual(['reconciler start', 'gateway build']);
      init();
      expect(fakeFlip.builds).toHaveLength(1);
    });

    it("is given the order client, the ledger, the gateway's portfolio reads and cancel, and the readiness of the order check", async () => {
      begin();
      init();
      const o = fakeFlip.builds[0]!;
      expect(o.orders).toBe(ORDER_CLIENT);
      expect(o.ledger).toBe(ledgerStub);
      expect(o.portfolio).toBe(fakeGateway.builds[0]!.portfolio); // the same reads, signed with the read key at each call
      const cancel = vi.fn(async () => ({ kind: 'canceled' }) as never);
      fakeGateway.gateways[0]!.cancel = cancel;
      expect(await o.cancel('order-key-7')).toEqual({ kind: 'canceled' });
      expect(cancel).toHaveBeenCalledWith('order-key-7');
      expect(o.ordersChecked()).toBe(false);
      reconcilerReady = true;
      expect(o.ordersChecked()).toBe(true);
    });

    it("gives it the gateway's fill floor, read at each call: 0 before any fill, then the same as the gateway's", () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      try {
        begin();
        init();
        const o = fakeFlip.builds[0]!;
        expect(fakeGateway.builds[0]!.lastFillMs()).toBeUndefined();
        expect(o.lastFillMs()).toBe(0);
        emitAll(fill('KXTEST-1', NOW - 2_000));
        expect(o.lastFillMs()).toBe(NOW - 2_000);
        expect(o.lastFillMs()).toBe(fakeGateway.builds[0]!.lastFillMs());
        emitAll({ kind: 'stream-start', channel: 'fill' });
        expect(o.lastFillMs()).toBe(NOW + FEED_GAP_FLOOR_MS);
      } finally {
        clock.mockRestore();
      }
    });

    it("gives it a latch that follows the latch state, and sets when no state is read", () => {
      begin();
      init({ latched: true });
      const o = fakeFlip.builds[0]!;
      expect(o.latched()).toBe(true);
      control.deliver({ type: 'latch', latched: false });
      expect(o.latched()).toBe(false);
      control.deliver({ type: 'latch', latched: true });
      expect(o.latched()).toBe(true);
    });

    it('sends its lines to main as diagnostics', () => {
      begin();
      init();
      fakeFlip.builds[0]!.log("never-flip: 1 of improvedbroccoli's orders cancelled after a fill, so no position can flip");
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: "never-flip: 1 of improvedbroccoli's orders cancelled after a fill, so no position can flip" });
    });

    it('builds none in a simulated run', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      begin();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      expect(fakeGateway.builds).toEqual([]);
      expect(fakeFlip.builds).toEqual([]);
      emitAll(fill('KXTEST-1'));
      expect(fakeFlip.afterFills).toEqual([]);
    });

    it('builds none without a gateway (no ledger)', () => {
      begin({ startLedger: undefined });
      init();
      expect(fakeFlip.builds).toEqual([]);
      expect(fakeGateway.builds).toEqual([]);
    });

    it('says one fixed line, never the error, when the builder throws, and the gateway still stands and looks up its orders', () => {
      fakeFlip.throwOnBuild = true;
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeGateway.lookUpOpens).toBe(1);
      expect(diagnostics().filter((d) => d === 'gateway: the never-flip guard could not be started')).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      emitAll(fill('KXTEST-1')); // nobody to feed
      expect(fakeFlip.afterFills).toEqual([]);
      expect(exit).not.toHaveBeenCalled();
    });

    describe('what the private feed feeds it', () => {
      it("a fill calls `afterFill` with the fill's ticker", () => {
        begin();
        init();
        emitAll(fill('KXTEST-26NOV17-T1'));
        expect(fakeFlip.afterFills).toEqual(['KXTEST-26NOV17-T1']);
        expect(fakeFlip.rechecks).toBe(0);
      });

      it('an order update with a fill count above 0 calls `afterFill` with its ticker', () => {
        begin();
        init();
        emitAll(orderUpdate('KXTEST-26NOV17-T2', 1));
        emitAll(orderUpdate('KXTEST-26NOV17-T3', 25));
        expect(fakeFlip.afterFills).toEqual(['KXTEST-26NOV17-T2', 'KXTEST-26NOV17-T3']);
        expect(fakeFlip.rechecks).toBe(0);
      });

      it('an order update with no fills calls nothing', () => {
        begin();
        init();
        emitAll(orderUpdate('KXTEST-26NOV17-T2', 0));
        emitAll({ kind: 'order', order: { orderId: 'K-1', ticker: 'KXTEST-26NOV17-T2', status: 'resting' } });
        expect(fakeFlip.afterFills).toEqual([]);
        expect(fakeFlip.rechecks).toBe(0);
      });

      it.each(['fill', 'user_orders'] as const)('a stream start on the %s channel calls `recheckAll`', (channel) => {
        begin();
        init();
        emitAll({ kind: 'stream-start', channel });
        expect(fakeFlip.rechecks).toBe(1);
        expect(fakeFlip.afterFills).toEqual([]);
      });

      it.each(['fill', 'user_orders', undefined] as const)('a missed message on the %s channel calls `recheckAll`', (channel) => {
        begin();
        init();
        emitAll({ kind: 'missed', channel, why: 'unreadable' });
        expect(fakeFlip.rechecks).toBe(1);
        expect(fakeFlip.afterFills).toEqual([]);
      });

      it('a stream start or a missed message on the group channel, a change of state and a group update call nothing', () => {
        begin();
        init();
        emitAll({ kind: 'stream-start', channel: 'order_group_updates' });
        emitAll({ kind: 'missed', channel: 'order_group_updates', why: 'gap' });
        emitAll({ kind: 'state', state: 'live' });
        emitAll({ kind: 'group', update: { eventType: 'triggered', orderGroupId: 'G'.repeat(8), tsMs: NOW } });
        expect(fakeFlip.afterFills).toEqual([]);
        expect(fakeFlip.rechecks).toBe(0);
      });

      it('hears nothing, and throws nothing, while no guard exists', () => {
        begin({ startLedger: undefined });
        init(); // no gateway, so no guard: nothing is heard, and nothing throws
        emitAll(fill('KXTEST-1'));
        expect(fakeFlip.afterFills).toEqual([]);
        expect(exit).not.toHaveBeenCalled();
      });

      it('feeds it only after the fill floor is raised: what it reads of the floor when it hears an event already holds that event', () => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
        try {
          const seen: [string, number][] = [];
          const orig = fakeFlip.create;
          fakeFlip.create = (o) => {
            const g = orig(o);
            return {
              ...g,
              afterFill: (ticker) => {
                seen.push([ticker, o.lastFillMs()]);
                g.afterFill(ticker);
              },
              recheckAll: () => {
                seen.push(['recheck', o.lastFillMs()]);
                g.recheckAll();
              },
            };
          };
          begin();
          init();
          emitAll(fill('KXTEST-1', NOW - 2_000));
          emitAll({ kind: 'order', order: { orderId: 'K-1', ticker: 'KXTEST-2', status: 'resting', fillCount: 1, lastUpdatedTsMs: NOW - 1_000 } });
          emitAll({ kind: 'stream-start', channel: 'fill' });
          expect(seen).toEqual([
            ['KXTEST-1', NOW - 2_000],
            ['KXTEST-2', NOW - 1_000],
            ['recheck', NOW + FEED_GAP_FLOOR_MS],
          ]);
        } finally {
          clock.mockRestore();
        }
      });

      it('survives a guard that throws: the fill floor is still raised and the core goes on', () => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
        try {
          fakeFlip.throwOnCall = true;
          begin();
          init();
          emitAll(fill('KXTEST-1', NOW - 3_000));
          emitAll(orderUpdate('KXTEST-2', 1));
          emitAll({ kind: 'stream-start', channel: 'fill' });
          emitAll({ kind: 'missed', channel: undefined, why: 'unreadable' });
          expect(fakeFlip.afterFills).toEqual(['KXTEST-1', 'KXTEST-2']); // each was tried
          expect(fakeFlip.rechecks).toBe(2);
          expect(fakeGateway.builds[0]!.lastFillMs()).toBe(NOW + FEED_GAP_FLOOR_MS);
          expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
          expect(exit).not.toHaveBeenCalled();
        } finally {
          clock.mockRestore();
        }
      });

      it('survives a fill that has no ticker', () => {
        begin();
        init();
        emitAll({ kind: 'fill', fill: { tsMs: NOW }, raw: '{}' });
        expect(exit).not.toHaveBeenCalled();
      });

      it("does not disturb the ledger's or the gateway's own listening: the listener count is unchanged", () => {
        begin();
        init();
        expect(fakeLive.privateListeners).toHaveLength(3); // the ledger's, the keeper's, the gateway's fill-time listener (the guard has none of its own)
      });
    });

    describe('stopping it', () => {
      it('stops it once in the shutdown, ahead of the gateway, however often the shutdown is asked', async () => {
        begin();
        init();
        expect(fakeFlip.stops).toBe(0);
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
        expect(fakeFlip.stops).toBe(1);
        expect(order.slice(0, 4)).toEqual(['reconciler start', 'gateway build', 'flip stop', 'gateway stop']);
      });

      it('hears nothing once stopped', async () => {
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        emitAll(fill('KXTEST-1'));
        emitAll({ kind: 'stream-start', channel: 'fill' });
        expect(fakeFlip.afterFills).toEqual([]);
        expect(fakeFlip.rechecks).toBe(0);
      });

      it('goes on stopping the rest when the guard cannot stop, saying it without the error', async () => {
        fakeFlip.throwOnStop = true;
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(fakeGateway.stops).toBe(1);
        expect(logs).toContain('the never-flip guard could not be stopped cleanly');
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });
    });
  });

  // The one-action Close (step 9e-iii, KaDesk's decision 46 point 6): built right after the never-flip guard, from the same pieces, stopped ahead of the guard and the gateway.
  describe('the one-action Close (step 9e-iii)', () => {
    const NOW = 1_700_000_000_000;
    const FAILED = 'gateway: the one-action Close could not be started';
    const emitAll = (e: unknown): void => {
      for (const l of fakeLive.privateListeners) void l(e as PrivateEvent);
    };
    /** An order of Kalshi's as the order client lists it (only what the paging reads). */
    const listed = (orderId: string, clientOrderId = `c-${orderId}`) => ({ orderId, clientOrderId, ticker: 'KXTEST-26NOV17-T1' }) as never;
    type Read = { kind: 'ok'; orders: unknown[]; cursor: string; skipped: number } | { kind: 'failed'; code: string };
    const page = (orders: unknown[], cursor = '', skipped = 0): Read => ({ kind: 'ok', orders, cursor, skipped });
    /** An order client whose `getOrders` answers the given pages in turn (a function answers each call), recording each query. */
    const listing = (answers: (Read | Error)[] | ((q: Record<string, unknown>, call: number) => Read)) => {
      const queries: Record<string, unknown>[] = [];
      const getOrders = vi.fn(async (q: Record<string, unknown>) => {
        queries.push(q);
        if (typeof answers === 'function') return answers(q, queries.length - 1);
        const next = answers[queries.length - 1] ?? page([]);
        if (next instanceof Error) throw next;
        return next;
      });
      return { client: { getOrders }, queries };
    };
    const beginListing = (client: unknown): void =>
      begin({
        createOrderClient: (o) => {
          fakeOrders.clients.push(o);
          return client as never;
        },
      });
    const built = () => fakeOneClose.builds[0]!;

    beforeEach(() => {
      fakeOneClose.onStop = () => void order.push('close stop');
      fakeFlip.onStop = () => void order.push('flip stop');
    });

    it('is built once, right after the never-flip guard, and a second init does not build another', () => {
      const flip = fakeFlip.create;
      fakeFlip.create = (o) => {
        order.push('flip build');
        return flip(o);
      };
      const close = fakeOneClose.create;
      fakeOneClose.create = (o) => {
        order.push('close build');
        return close(o);
      };
      begin();
      expect(fakeOneClose.builds).toEqual([]); // not before init
      init();
      expect(fakeOneClose.builds).toHaveLength(1);
      expect(order).toEqual(['reconciler start', 'gateway build', 'flip build', 'close build']);
      init();
      expect(fakeOneClose.builds).toHaveLength(1);
    });

    it('is given the gateway, the store and the portfolio reads the gateway and the guard use', () => {
      begin();
      init();
      expect(built().gateway).toBe(fakeGateway.gateways[0]); // the order gateway itself
      expect(built().ledger).toBe(ledgerStub);
      expect(built().positions).toBe(fakeGateway.builds[0]!.portfolio.positions);
      expect(built().userDataTimestamp).toBe(fakeGateway.builds[0]!.portfolio.userDataTimestamp);
    });

    it("gives it the market read through the REST client at the order path's priority, a fresh read at each call", async () => {
      const market = vi.fn(async (ticker: string) => ({ ticker }));
      begin({ createKalshiRest: () => ({ client: { market } as never, limiter: REST_LIMITER as never }) });
      init();
      expect(await built().market('KXTEST-1')).toEqual({ ticker: 'KXTEST-1' });
      expect(await built().market('KXTEST-2')).toEqual({ ticker: 'KXTEST-2' });
      expect(market.mock.calls).toEqual([
        ['KXTEST-1', Priority.Orders],
        ['KXTEST-2', Priority.Orders],
      ]);
    });

    it("gives it the gateway's fill floor, read at each call: undefined before any fill, then the same as the gateway's", () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      try {
        begin();
        init();
        expect(built().lastFillMs()).toBeUndefined();
        expect(fakeGateway.builds[0]!.lastFillMs()).toBeUndefined();
        emitAll({ kind: 'fill', fill: { ticker: 'KXTEST-1', tsMs: NOW - 2_000 }, raw: '{}' });
        expect(built().lastFillMs()).toBe(NOW - 2_000);
        expect(built().lastFillMs()).toBe(fakeGateway.builds[0]!.lastFillMs());
        emitAll({ kind: 'stream-start', channel: 'fill' });
        expect(built().lastFillMs()).toBe(NOW + FEED_GAP_FLOOR_MS);
      } finally {
        clock.mockRestore();
      }
    });

    it("gives it the live book and its watch, read at each call, with the ticker asked", () => {
      const BOOK: BookForOrders = { feedLive: true, silentMs: 50, reliable: true, bestBid: 4_000, bestAsk: 4_200 };
      begin();
      init();
      expect(built().book('KXTEST-1')).toBeUndefined(); // not watched
      fakeLive.books['KXTEST-1'] = BOOK;
      expect(built().book('KXTEST-1')).toBe(BOOK);
      expect(built().book('KXTEST-2')).toBeUndefined();
      const release = built().watchBook('KXTEST-1');
      expect(fakeLive.watched).toEqual(['KXTEST-1']);
      expect(fakeLive.releases).toBe(0);
      release();
      expect(fakeLive.releases).toBe(1);
    });

    it('gives it no book and a watch that does nothing when the live module could not be started', () => {
      fakeLive.failStart = true;
      fakeLive.books['KXTEST-1'] = { feedLive: true, silentMs: 1, reliable: true, bestBid: 1, bestAsk: 2 }; // never asked: there is no module
      begin();
      init();
      expect(built().book('KXTEST-1')).toBeUndefined();
      expect(() => built().watchBook('KXTEST-1')()).not.toThrow();
      expect(fakeLive.watched).toEqual([]);
    });

    it("sends its lines to main as they are", () => {
      begin();
      init();
      built().log('close: the close filled the whole position');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'close: the close filled the whole position' });
    });

    describe("Kalshi's resting orders for one market (`restingOrders`)", () => {
      const TICKER = 'KXTEST-26NOV17-T1';

      it('names the subaccount it is given in every page it reads, not a fixed 0', async () => {
        const l = listing([page([listed('A')], 'next-1'), page([listed('B')], '')]);
        beginListing(l.client);
        init();
        expect((await built().restingOrders(TICKER, 7))?.map((o) => o.orderId)).toEqual(['A', 'B']);
        expect(l.queries).toEqual([
          { ticker: TICKER, status: 'resting', subaccount: 7, limit: 1000 },
          { ticker: TICKER, status: 'resting', subaccount: 7, limit: 1000, cursor: 'next-1' },
        ]);
      });

      it("asks the order client for the primary account's resting orders of the market, and gives every page's orders", async () => {
        const l = listing([page([listed('A'), listed('B')], 'next-1'), page([listed('C')], '')]);
        beginListing(l.client);
        init();
        const got = await built().restingOrders(TICKER, 0);
        expect(got?.map((o) => o.orderId)).toEqual(['A', 'B', 'C']);
        expect(l.queries).toEqual([
          { ticker: TICKER, status: 'resting', subaccount: 0, limit: 1000 },
          { ticker: TICKER, status: 'resting', subaccount: 0, limit: 1000, cursor: 'next-1' },
        ]);
      });

      it('counts an order a page repeats once', async () => {
        const l = listing([page([listed('A'), listed('B')], 'next-1'), page([listed('B'), listed('C')], '')]);
        beginListing(l.client);
        init();
        expect((await built().restingOrders(TICKER, 0))?.map((o) => o.orderId)).toEqual(['A', 'B', 'C']);
      });

      it('gives an empty list for a market with nothing resting', async () => {
        const l = listing([page([])]);
        beginListing(l.client);
        init();
        expect(await built().restingOrders(TICKER, 0)).toEqual([]);
      });

      it('gives undefined, and reads no further, for a page whose cursor is not text (here or in a read-back)', async () => {
        const noText = (): Read => ({ kind: 'ok', orders: [listed('A', 'c-1')], cursor: undefined, skipped: 0 }) as never;
        const l = listing(() => noText());
        beginListing(l.client);
        init();
        expect(await built().restingOrders(TICKER, 0)).toBeUndefined();
        expect(l.queries).toHaveLength(1);
        expect(await built().readOrder(TICKER, 'c-9', 0)).toBeUndefined();
        expect(l.queries).toHaveLength(2); // the read-back read one page too, and stopped
      });

      it.each([
        ['a read that failed', [{ kind: 'failed', code: 'unreadable' } as Read]],
        ['an order that did not parse', [page([listed('A')], '', 1)]],
        ['an order that did not parse on a later page', [page([listed('A')], 'next-1'), page([listed('B')], '', 1)]],
        ['an order that did not parse, with more pages to come', [page([listed('A', 'c-1')], 'next-1', 2), page([listed('B')], '')]],
        ['a read that throws', [new Error('ZZSECRET read failed')]],
        ['a cursor that repeats', [page([listed('A')], 'same'), page([listed('B')], 'same')]],
        ['a failure on a later page', [page([listed('A')], 'next-1'), { kind: 'failed', code: 'unreadable' } as Read]],
      ])('gives undefined, never a partial list, for %s', async (_name, answers) => {
        const l = listing(answers as (Read | Error)[]);
        beginListing(l.client);
        init();
        expect(await built().restingOrders(TICKER, 0)).toBeUndefined();
        expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
      });

      it('gives undefined when there are more than five pages, and reads no more than five', async () => {
        const l = listing((_q, call) => page([listed(`O${call}`)], `next-${call}`));
        beginListing(l.client);
        init();
        expect(await built().restingOrders(TICKER, 0)).toBeUndefined();
        expect(l.queries).toHaveLength(5);
      });

      it('gives the whole list when it ends on the fifth page', async () => {
        const l = listing((_q, call) => page([listed(`O${call}`)], call === 4 ? '' : `next-${call}`));
        beginListing(l.client);
        init();
        expect(await built().restingOrders(TICKER, 0)).toHaveLength(5);
        expect(l.queries).toHaveLength(5);
      });
    });

    describe('an order read back by its client order ID (`readOrder`)', () => {
      it('names the subaccount it is given in every page it reads, not a fixed 0', async () => {
        const l = listing([page([listed('A', 'c-1')], 'next-1'), page([listed('B', 'c-2')], '')]);
        beginListing(l.client);
        init();
        expect((await built().readOrder('KXTEST-26NOV17-T1', 'c-2', 7))?.orderId).toBe('B');
        expect(l.queries).toEqual([
          { ticker: 'KXTEST-26NOV17-T1', subaccount: 7, limit: 1000 },
          { ticker: 'KXTEST-26NOV17-T1', subaccount: 7, limit: 1000, cursor: 'next-1' },
        ]);
      });

      const TICKER = 'KXTEST-26NOV17-T1';

      it("asks for the market's orders of the primary account with no status filter, and gives the one with that client order ID", async () => {
        const l = listing([page([listed('A', 'c-1'), listed('B', 'c-2'), listed('C', 'c-3')])]);
        beginListing(l.client);
        init();
        const got = await built().readOrder(TICKER, 'c-2', 0);
        expect(got?.orderId).toBe('B');
        expect(l.queries).toEqual([{ ticker: TICKER, subaccount: 0, limit: 1000 }]);
        expect('status' in l.queries[0]!).toBe(false);
      });

      it('goes on to the next page for it, and stops at the page that has it', async () => {
        const l = listing([page([listed('A', 'c-1')], 'next-1'), page([listed('B', 'c-2')], 'next-2'), page([listed('C', 'c-3')], '')]);
        beginListing(l.client);
        init();
        expect((await built().readOrder(TICKER, 'c-2', 0))?.orderId).toBe('B');
        expect(l.queries).toEqual([
          { ticker: TICKER, subaccount: 0, limit: 1000 },
          { ticker: TICKER, subaccount: 0, limit: 1000, cursor: 'next-1' },
        ]);
      });

      it('gives the order found on a page that also has orders that did not parse', async () => {
        const l = listing([page([listed('A', 'c-1'), listed('B', 'c-2')], 'next-1', 2), page([listed('C', 'c-3')], '')]);
        beginListing(l.client);
        init();
        expect((await built().readOrder(TICKER, 'c-2', 0))?.orderId).toBe('B');
        expect(l.queries).toHaveLength(1);
      });

      it.each([
        ['the last page', [page([listed('A', 'c-1')], '', 1)], 1],
        ['a page with more pages to come, which are not read (the order is on the next one)', [page([listed('A', 'c-1')], 'next-1', 1), page([listed('B', 'c-9')], '')], 1],
        ['a later page', [page([listed('A', 'c-1')], 'next-1'), page([listed('B', 'c-2')], '', 1)], 2],
      ])('gives undefined, not "not found", when the order is not on %s that has orders that did not parse', async (_name, answers, reads) => {
        const l = listing(answers as (Read | Error)[]);
        beginListing(l.client);
        init();
        expect(await built().readOrder(TICKER, 'c-9', 0)).toBeUndefined();
        expect(l.queries).toHaveLength(reads);
      });

      it('gives undefined for an order the whole list does not have', async () => {
        const l = listing([page([listed('A', 'c-1')], 'next-1'), page([listed('B', 'c-2')], '')]);
        beginListing(l.client);
        init();
        expect(await built().readOrder(TICKER, 'c-9', 0)).toBeUndefined();
        expect(l.queries).toHaveLength(2);
      });

      it('reads at most three pages: an order further back is not found', async () => {
        const l = listing((_q, call) => page([listed(`O${call}`, `c-${call}`)], `next-${call}`));
        beginListing(l.client);
        init();
        expect(await built().readOrder(TICKER, 'c-9', 0)).toBeUndefined();
        expect(l.queries).toHaveLength(3);
      });

      it.each([
        ['a read that failed', [{ kind: 'failed', code: 'unreadable' } as Read]],
        ['an order that did not parse', [page([listed('A', 'c-1')], '', 1)]],
        ['a read that throws', [new Error('ZZSECRET read failed')]],
        ['a cursor that repeats', [page([listed('A', 'c-1')], 'same'), page([listed('B', 'c-2')], 'same')]],
      ])('gives undefined for %s', async (_name, answers) => {
        const l = listing(answers as (Read | Error)[]);
        beginListing(l.client);
        init();
        expect(await built().readOrder(TICKER, 'c-9', 0)).toBeUndefined();
        expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
      });
    });

    it('builds none in a simulated run', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      begin();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      expect(fakeGateway.builds).toEqual([]);
      expect(fakeOneClose.builds).toEqual([]);
    });

    it('builds none without a gateway (no ledger)', () => {
      begin({ startLedger: undefined });
      init();
      expect(fakeGateway.builds).toEqual([]);
      expect(fakeOneClose.builds).toEqual([]);
    });

    it('builds none when the gateway could not be built', () => {
      fakeGateway.throwOnBuild = true;
      begin();
      init();
      expect(fakeOneClose.builds).toEqual([]);
      expect(diagnostics()).toContain('gateway: the order gateway could not be started');
      expect(diagnostics()).not.toContain(FAILED);
    });

    it('says one fixed line, never the error, when the builder throws, and the gateway and the guard still stand', () => {
      fakeOneClose.throwOnBuild = true;
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeFlip.builds).toHaveLength(1);
      expect(fakeGateway.lookUpOpens).toBe(1); // the lookup of past orders still starts
      expect(diagnostics().filter((d) => d === FAILED)).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      emitAll({ kind: 'fill', fill: { ticker: 'KXTEST-1', tsMs: NOW }, raw: '{}' });
      expect(fakeFlip.afterFills).toEqual(['KXTEST-1']); // the guard is still fed
      expect(exit).not.toHaveBeenCalled();
    });

    it('says nothing of it when the guard could not be built: the Close is built all the same', () => {
      fakeFlip.throwOnBuild = true;
      begin();
      init();
      expect(fakeOneClose.builds).toHaveLength(1);
      expect(diagnostics()).toContain('gateway: the never-flip guard could not be started');
      expect(diagnostics()).not.toContain(FAILED);
    });

    describe('stopping it', () => {
      it('stops it once in the shutdown, ahead of the guard and the gateway, however often the shutdown is asked', async () => {
        begin();
        init();
        expect(fakeOneClose.stops).toBe(0);
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
        expect(fakeOneClose.stops).toBe(1);
        expect(order.slice(0, 5)).toEqual(['reconciler start', 'gateway build', 'close stop', 'flip stop', 'gateway stop']);
      });

      it('goes on stopping the rest when the Close cannot stop, saying it without the error', async () => {
        fakeOneClose.throwOnStop = true;
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(fakeFlip.stops).toBe(1);
        expect(fakeGateway.stops).toBe(1);
        expect(logs).toContain('the one-action Close could not be stopped cleanly');
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });
    });
  });

  // The ticket service (ticket-i, KaDesk's decision 47): built right after the one-action Close, from the same pieces, handed to the data channel, stopped ahead of the Close.
  describe('the ticket service (ticket-i)', () => {
    const NOW = 1_700_000_000_000;
    const FAILED = 'gateway: the ticket could not be started';
    const T = 'KXTEST-26NOV17-T1';
    const emitAll = (e: unknown): void => {
      for (const l of fakeLive.privateListeners) void l(e as PrivateEvent);
    };
    const built = () => fakeTicket.builds[0]!;

    beforeEach(() => {
      fakeTicket.onStop = () => void order.push('ticket stop');
      fakeOneClose.onStop = () => void order.push('close stop');
      fakeFlip.onStop = () => void order.push('flip stop');
    });

    it('is built once, right after the one-action Close, and a second init does not build another', () => {
      const close = fakeOneClose.create;
      fakeOneClose.create = (o) => {
        order.push('close build');
        return close(o);
      };
      const ticket = fakeTicket.create;
      fakeTicket.create = (o) => {
        order.push('ticket build');
        return ticket(o);
      };
      begin();
      expect(fakeTicket.builds).toEqual([]); // not before init
      init();
      expect(fakeTicket.builds).toHaveLength(1);
      expect(order).toEqual(['reconciler start', 'gateway build', 'close build', 'ticket build']);
      init();
      expect(fakeTicket.builds).toHaveLength(1);
    });

    it('is given the gateway, the Close, the store, the portfolio reads', () => {
      begin();
      init();
      expect(built().gateway).toBe(fakeGateway.gateways[0]);
      expect(built().oneClose).toBe(fakeOneClose.closes[0]);
      expect(built().ledger).toBe(ledgerStub);
      expect(built().positions).not.toBe(fakeGateway.builds[0]!.portfolio.positions); // its own, at the interactive priority
    });

    it("gives it the order tracker the gateway has as its `steps` (Kenning's decision 46), and what it records goes to that tracker", () => {
      const record = vi.fn();
      const tracker = { onPrivate: () => undefined, record, pending: () => 0, holds: () => false, stop: () => undefined };
      begin({ startOrderTracker: () => tracker });
      init();
      expect(built().steps).toBeDefined();
      expect(built().steps).toBe(tracker);
      expect(built().steps).toBe(fakeGateway.builds[0]!.steps);
      const step = { orderKey: 'k-1', kind: 'canceled', atMs: NOW, orderId: 'o-1', count: 3 } as never;
      built().steps!.record([step]);
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith([step]);
    });

    describe("what the private feed has delivered for an order (`feedFills`, the take's end waits for it)", () => {
      const fillOf = (orderId: string, tradeId: string, count: number) => ({ kind: 'fill', fill: { orderId, tradeId, count, tsMs: Date.now() }, raw: '{}' });
      const updateOf = (orderId: string, fillCount: number) => ({ kind: 'order', order: { orderId, fillCount, lastUpdatedTsMs: Date.now() } });

      it('is wired to the ticket service, and says 0 for an order the feed has not delivered anything for', () => {
        begin();
        init();
        expect(built().feedFills).toBeDefined();
        expect(built().feedFills!('O-1')).toBe(0);
      });

      it("counts a feed fill for an order ID, each trade once, and no other order's", () => {
        begin();
        init();
        emitAll(fillOf('O-1', 'T-1', 60));
        expect(built().feedFills!('O-1')).toBe(60);
        emitAll(fillOf('O-1', 'T-1', 60)); // the same trade again (a replay) counts once
        emitAll(fillOf('O-1', 'T-2', 40));
        emitAll(fillOf('O-2', 'T-3', 500));
        expect(built().feedFills!('O-1')).toBe(100);
        expect(built().feedFills!('O-2')).toBe(500);
      });

      it("counts an order update's fill count, and takes the larger of it and the fills' sum", () => {
        begin();
        init();
        emitAll(updateOf('O-1', 100));
        expect(built().feedFills!('O-1')).toBe(100);
        emitAll(updateOf('O-1', 50)); // an earlier-looking update never lowers it
        expect(built().feedFills!('O-1')).toBe(100);
        emitAll(fillOf('O-1', 'T-1', 30));
        expect(built().feedFills!('O-1')).toBe(100);
        emitAll(fillOf('O-1', 'T-2', 90));
        expect(built().feedFills!('O-1')).toBe(120);
      });

      it('a message it cannot read is not counted and never throws into the feed', () => {
        begin();
        init();
        emitAll({ kind: 'fill', fill: {}, raw: '{}' });
        emitAll({ kind: 'order', order: {} });
        emitAll({ kind: 'state', state: 'live' });
        expect(built().feedFills!('O-1')).toBe(0);
        emitAll(fillOf('O-1', 'T-1', 10));
        expect(built().feedFills!('O-1')).toBe(10);
      });

      it('a message with an order ID whose other fields throw is not counted and never throws into the feed (the note guard)', () => {
        begin();
        init();
        const boom = (): never => {
          throw new Error('x');
        };
        // the order ID is read, then the trade ID throws inside the note
        emitAll({ kind: 'fill', fill: { orderId: 'O-9', get tradeId() { return boom(); }, count: 10, tsMs: Date.now() }, raw: '{}' });
        emitAll({ kind: 'fill', fill: { orderId: 'O-9', tradeId: 'T-9', count: 'many', tsMs: Date.now() }, raw: '{}' }); // malformed count
        expect(built().feedFills!('O-9')).toBe(0);
        emitAll(fillOf('O-9', 'T-10', 10));
        expect(built().feedFills!('O-9')).toBe(10);
      });

      it("keeps an entry only for an event that carries a fill: a burst of order updates with no fill neither creates nor evicts one", () => {
        begin();
        init();
        emitAll(fillOf('O-take', 'T-1', 70));
        for (let i = 0; i < 600; i++) emitAll(updateOf(`U-${i}`, 0));
        expect(built().feedFills!('O-take')).toBe(70);
        expect(built().feedFills!('U-0')).toBe(0);
        emitAll(updateOf('O-take', 0)); // and an update with no fill adds nothing to an order that has one
        expect(built().feedFills!('O-take')).toBe(70);
        emitAll(updateOf('U-new', 5)); // an update that shows a fill makes one
        expect(built().feedFills!('U-new')).toBe(5);
      });

      it("is noted after the fill floor covers the event: when `feedFills` first reports a fill or an update's count, `lastFillMs` is already at or past that event's time", () => {
        begin();
        init();
        const floor = (): number | undefined => fakeGateway.builds[0]!.lastFillMs();
        const feed = built().feedFills!;
        // a read the note makes of the event's own fields happens after the floor was raised: it sees the floor then
        for (const kind of ['fill', 'order'] as const) {
          const at = Date.now() - 3_000;
          const orderId = `O-floor-${kind}`;
          const seenFloor: Array<number | undefined> = [];
          const tracked = {
            get tradeId() {
              seenFloor.push(floor());
              return `T-${orderId}`;
            },
          };
          if (kind === 'fill') emitAll({ kind: 'fill', fill: Object.defineProperties({ orderId, count: 40, tsMs: at }, Object.getOwnPropertyDescriptors(tracked)), raw: '{}' });
          else {
            const order = {
              orderId,
              lastUpdatedTsMs: at,
              get fillCount() {
                seenFloor.push(floor());
                return 40;
              },
            };
            emitAll({ kind: 'order', order });
          }
          expect(feed(orderId)).toBe(40);
          expect(floor()).toBeGreaterThanOrEqual(at);
          expect(seenFloor.length).toBeGreaterThan(0);
          // every read of the event's field after the floor's own (the order update's first read) saw the floor at or past the event's time
          for (const f of kind === 'fill' ? seenFloor : seenFloor.slice(1)) expect(f).toBeGreaterThanOrEqual(at);
        }
      });

      it('keeps the newest 500 order IDs: the oldest is forgotten', () => {
        begin();
        init();
        for (let i = 0; i < 501; i++) emitAll(fillOf(`O-${i}`, `T-${i}`, 10));
        expect(built().feedFills!('O-0')).toBe(0);
        expect(built().feedFills!('O-1')).toBe(10);
        expect(built().feedFills!('O-500')).toBe(10);
      });
    });

    describe("the take's read-back (`readOrder`, Kenning's decision 46)", () => {
      type Read = { kind: 'ok'; orders: unknown[]; cursor: string; skipped: number } | { kind: 'failed'; code: string };
      const listed = (orderId: string, clientOrderId: string) => ({ orderId, clientOrderId, ticker: T }) as never;
      const page = (orders: unknown[], cursor = ''): Read => ({ kind: 'ok', orders, cursor, skipped: 0 });

      it("reads the order by its client order ID on the subaccount it is given, as the Close's read-back does: the primary account's market orders, with no status filter", async () => {
        const queries: Record<string, unknown>[] = [];
        const answers = [page([listed('A', 'c-1')], 'next-1'), page([listed('B', 'c-2'), listed('C', 'c-3')])];
        const client = {
          getOrders: vi.fn(async (q: Record<string, unknown>) => {
            queries.push(q);
            return answers[queries.length - 1] ?? page([]);
          }),
        };
        begin({
          createOrderClient: (o) => {
            fakeOrders.clients.push(o);
            return client as never;
          },
        });
        init();
        expect(built().readOrder).toBeDefined();
        expect((await built().readOrder!(T, 'c-2', 7))?.orderId).toBe('B');
        expect(queries).toEqual([
          { ticker: T, subaccount: 7, limit: 1000 },
          { ticker: T, subaccount: 7, limit: 1000, cursor: 'next-1' },
        ]);
        expect('status' in queries[0]!).toBe(false);
      });
    });

    it("gives it the market read through the REST client at the interactive priority, behind the order path's reads, a fresh read at each call", async () => {
      const market = vi.fn(async (ticker: string) => ({ ticker }));
      begin({ createKalshiRest: () => ({ client: { market } as never, limiter: REST_LIMITER as never }) });
      init();
      expect(await built().market('KXTEST-1')).toEqual({ ticker: 'KXTEST-1' });
      expect(await built().market('KXTEST-2')).toEqual({ ticker: 'KXTEST-2' });
      expect(market.mock.calls).toEqual([
        ['KXTEST-1', Priority.Interactive],
        ['KXTEST-2', Priority.Interactive],
      ]);
      expect(Priority.Orders).toBeLessThan(Priority.Interactive);
    });

    it("gives it the fee lookup, which reads the given ticker's market at the interactive priority, behind the order path's reads, and answers undefined when the fee can't be known", async () => {
      const calls: [string, unknown, unknown][] = [];
      const client = {
        marketRaw: async (ticker: string, priority?: unknown) => {
          calls.push(['marketRaw', ticker, priority]);
          return { event_ticker: '' };
        },
      };
      begin({ createKalshiRest: () => ({ client: client as never, limiter: REST_LIMITER as never }) });
      init();
      await expect(built().feeOf('KXA-26JAN01-T1')).resolves.toBeUndefined();
      await built().feeOf('KXB-26JAN01-T2');
      expect(calls).toEqual([
        ['marketRaw', 'KXA-26JAN01-T1', Priority.Interactive],
        ['marketRaw', 'KXB-26JAN01-T2', Priority.Interactive],
      ]);
    });

    it('gives it the live book and its watch, read at each call, with the ticker asked', () => {
      const BOOK: BookForOrders = { feedLive: true, silentMs: 50, reliable: true, bestBid: 4_000, bestAsk: 4_200 };
      begin();
      init();
      expect(built().book(T)).toBeUndefined(); // not watched
      fakeLive.books[T] = BOOK;
      expect(built().book(T)).toBe(BOOK);
      expect(built().book('KXTEST-2')).toBeUndefined();
      const release = built().watchBook(T);
      expect(fakeLive.watched).toEqual([T]);
      expect(fakeLive.releases).toBe(0);
      release();
      expect(fakeLive.releases).toBe(1);
    });

    it('gives it no book and a watch that does nothing when the live module could not be started', () => {
      fakeLive.failStart = true;
      begin();
      init();
      expect(built().book(T)).toBeUndefined();
      expect(() => built().watchBook(T)()).not.toThrow();
      expect(fakeLive.watched).toEqual([]);
    });

    it('sends its lines to main as they are', () => {
      begin();
      init();
      built().log('ticket: a line');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'ticket: a line' });
    });

    describe('what it hears of the private feed (`onOrdersChanged`)', () => {
      it("tells a listener each fill and each order update, with the market's ticker", () => {
        begin();
        init();
        const heard: (string | undefined)[] = [];
        built().onOrdersChanged((t) => heard.push(t));
        emitAll({ kind: 'fill', fill: { ticker: T, tsMs: NOW }, raw: '{}' });
        emitAll({ kind: 'order', order: { ticker: 'KXTEST-2', fillCount: 0, lastUpdatedTsMs: NOW } });
        emitAll({ kind: 'order', order: { ticker: 'KXTEST-3', fillCount: 100, lastUpdatedTsMs: NOW } });
        expect(heard).toEqual([T, 'KXTEST-2', 'KXTEST-3']);
      });

      it('tells it with no ticker when the event has none', () => {
        begin();
        init();
        const heard: (string | undefined)[] = [];
        built().onOrdersChanged((t) => heard.push(t));
        emitAll({ kind: 'fill', fill: { ticker: '', tsMs: NOW }, raw: '{}' });
        emitAll({ kind: 'order', order: { fillCount: 0 } });
        expect(heard).toEqual([undefined, undefined]);
      });

      it('does not tell it of the other events of the feed', () => {
        begin();
        init();
        const heard: (string | undefined)[] = [];
        built().onOrdersChanged((t) => heard.push(t));
        emitAll({ kind: 'stream-start', channel: 'fill' });
        emitAll({ kind: 'missed', channel: 'user_orders', why: 'gap' });
        emitAll({ kind: 'state', state: 'live' });
        emitAll({ kind: 'group', update: {} });
        expect(heard).toEqual([]);
      });

      it('tells every listener, stops telling one that was released, and goes on when a listener throws, feeding the guard as before', () => {
        begin();
        init();
        const a: (string | undefined)[] = [];
        const b: (string | undefined)[] = [];
        built().onOrdersChanged(() => {
          throw new Error('listener failed for KXSECRET-1');
        });
        const releaseA = built().onOrdersChanged((t) => a.push(t));
        built().onOrdersChanged((t) => b.push(t));
        emitAll({ kind: 'fill', fill: { ticker: T, tsMs: NOW }, raw: '{}' });
        releaseA();
        emitAll({ kind: 'fill', fill: { ticker: 'KXTEST-2', tsMs: NOW }, raw: '{}' });
        expect(a).toEqual([T]);
        expect(b).toEqual([T, 'KXTEST-2']);
        expect(fakeFlip.afterFills).toEqual([T, 'KXTEST-2']);
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });

      it('tells nothing once the ticket is stopped', async () => {
        begin();
        init();
        const heard: (string | undefined)[] = [];
        built().onOrdersChanged((t) => heard.push(t));
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        emitAll({ kind: 'fill', fill: { ticker: T, tsMs: NOW }, raw: '{}' });
        expect(heard).toEqual([]);
      });
    });

    it('builds none in a simulated run', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      begin();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      expect(fakeTicket.builds).toEqual([]);
    });

    it('builds none without a gateway (no ledger)', () => {
      begin({ startLedger: undefined });
      init();
      expect(fakeTicket.builds).toEqual([]);
    });

    it('builds none when the gateway could not be built, and says only that', () => {
      fakeGateway.throwOnBuild = true;
      begin();
      init();
      expect(fakeTicket.builds).toEqual([]);
      expect(diagnostics()).toContain('gateway: the order gateway could not be started');
      expect(diagnostics()).not.toContain(FAILED);
    });

    it('says one fixed line, never the error, when the builder throws, and the gateway, the guard and the Close still stand', () => {
      fakeTicket.throwOnBuild = true;
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeFlip.builds).toHaveLength(1);
      expect(fakeOneClose.builds).toHaveLength(1);
      expect(fakeGateway.lookUpOpens).toBe(1); // the lookup of past orders still starts
      expect(diagnostics().filter((d) => d === FAILED)).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      emitAll({ kind: 'fill', fill: { ticker: T, tsMs: NOW }, raw: '{}' });
      expect(fakeFlip.afterFills).toEqual([T]); // the guard is still fed
      expect(exit).not.toHaveBeenCalled();
    });

    it('builds none when the Close could not be built: the ticket needs it, and says its fixed line', () => {
      fakeOneClose.throwOnBuild = true;
      begin();
      init();
      expect(fakeTicket.builds).toEqual([]);
      expect(diagnostics()).toContain('gateway: the one-action Close could not be started');
      expect(diagnostics().filter((d) => d === FAILED)).toHaveLength(1);
      expect(fakeFlip.builds).toHaveLength(1);
    });

    it('says nothing of it when the guard could not be built: the ticket is built all the same', () => {
      fakeFlip.throwOnBuild = true;
      begin();
      init();
      expect(fakeTicket.builds).toHaveLength(1);
      expect(diagnostics()).not.toContain(FAILED);
    });

    describe('stopping it', () => {
      it('stops it once in the shutdown, ahead of the Close, the guard and the gateway, however often the shutdown is asked', async () => {
        begin();
        init();
        expect(fakeTicket.stops).toBe(0);
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
        expect(fakeTicket.stops).toBe(1);
        expect(order.slice(0, 6)).toEqual(['reconciler start', 'gateway build', 'ticket stop', 'close stop', 'flip stop', 'gateway stop']);
      });

      it('goes on stopping the rest when the ticket cannot stop, saying it without the error', async () => {
        fakeTicket.throwOnStop = true;
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(fakeOneClose.stops).toBe(1);
        expect(fakeFlip.stops).toBe(1);
        expect(fakeGateway.stops).toBe(1);
        expect(logs).toContain('the ticket could not be stopped cleanly');
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });
    });

    describe('on the data channel', () => {
      const putBack = (port: FakePort, id: number) => port.send({ type: 'ticket-put-back', id, ticker: T });
      const answerTo = async (port: FakePort, id: number) => {
        await until(() => port.posted.some((m) => 'id' in m && m.id === id), `the answer to ${id}`);
        return port.posted.find((m) => 'id' in m && m.id === id);
      };

      it('answers a ticket request with the error before init, and with the service once it is built', async () => {
        begin();
        const port = attach();
        putBack(port, 1);
        expect(await answerTo(port, 1)).toEqual({ type: 'error', id: 1, message: 'the ticket is not available' });
        init();
        putBack(port, 2);
        expect(await answerTo(port, 2)).toEqual({ type: 'ticket-put-back-result', id: 2, result: { kind: 'none' } });
      });

      it('routes each request to the service the core built', async () => {
        begin();
        init();
        const s = fakeTicket.services[0]!;
        const seen: string[] = [];
        s.preview = async () => (seen.push('preview'), { kind: 'unavailable', reason: 'r' });
        s.place = async () => (seen.push('place'), { kind: 'placed' });
        s.cancel = async () => (seen.push('cancel'), { kind: 'canceled' });
        s.close = async () => (seen.push('close'), { kind: 'blocked' });
        const port = attach();
        const intent = { ticker: T, side: 'yes', action: 'buy', price: 4_000, count: 100 };
        port.send({ type: 'ticket-preview', id: 1, intent });
        port.send({ type: 'ticket-place', id: 2, intent });
        port.send({ type: 'ticket-cancel', id: 3, orderKey: '123e4567-e89b-12d3-a456-426614174000' });
        port.send({ type: 'ticket-close', id: 4, ticker: T });
        for (const id of [1, 2, 3, 4]) await answerTo(port, id);
        expect(seen.sort()).toEqual(['cancel', 'close', 'place', 'preview']);
      });

      it('never lets a close that still carries the old press reach the service (one press sends a close: fluffyfiesta\'s decision 15, cut 1)', async () => {
        begin();
        init();
        let closes = 0;
        fakeTicket.services[0]!.close = async () => (closes++, { kind: 'blocked' });
        const port = attach();
        port.send({ type: 'ticket-close', id: 1, ticker: T, press: true });
        port.send({ type: 'ticket-close', id: 2, ticker: T, press: false });
        await until(() => port.posted.length >= 2, 'the answers');
        expect(closes).toBe(0);
        expect(port.posted.every((m) => m.type === 'error')).toBe(true);
      });

      it('answers with the error when the ticket could not be built', async () => {
        fakeTicket.throwOnBuild = true;
        begin();
        init();
        const port = attach();
        putBack(port, 1);
        expect(await answerTo(port, 1)).toEqual({ type: 'error', id: 1, message: 'the ticket is not available' });
      });

      it('never reaches the stopped service once the shutdown is complete', async () => {
        begin();
        init();
        const port = attach();
        let calls = 0;
        fakeTicket.services[0]!.putBack = async () => (calls++, { kind: 'none' });
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        putBack(port, 1);
        await new Promise((r) => setTimeout(r, 20));
        expect(calls).toBe(0);
      });
    });
  });

  // The account-wide orders and positions panel's view (step 14): built right after the ticket service, from the same pieces, handed to the data channel, stopped with the ticket.
  describe('the account view (step 14)', () => {
    const FAILED = 'gateway: the account view could not be started';
    const T = 'KXTEST-26NOV17-T1';
    const pem = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const KEY = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-000A', pem: pem() };
    const emitAll = (e: unknown): void => {
      for (const l of fakeLive.privateListeners) void l(e as PrivateEvent);
    };
    const built = () => fakeAccountView.builds[0]!;
    type Read = { kind: 'ok'; orders: unknown[]; cursor: string; skipped: number } | { kind: 'failed'; code: string };
    const page = (ids: string[], cursor = '', skipped = 0): Read => ({ kind: 'ok', orders: ids.map((orderId) => ({ orderId, clientOrderId: `c-${orderId}`, ticker: T })), cursor, skipped });
    /** An order client whose `getOrders` answers the given pages in turn (a function answers each call), recording each query. */
    const listing = (answers: (Read | Error)[] | ((q: Record<string, unknown>, call: number) => Read)) => {
      const queries: Record<string, unknown>[] = [];
      const getOrders = vi.fn(async (q: Record<string, unknown>) => {
        queries.push(q);
        if (typeof answers === 'function') return answers(q, queries.length - 1);
        const next = answers[queries.length - 1] ?? page([]);
        if (next instanceof Error) throw next;
        return next;
      });
      return { client: { getOrders }, queries };
    };
    const beginListing = (client: unknown): void =>
      begin({
        createOrderClient: (o) => {
          fakeOrders.clients.push(o);
          return client as never;
        },
      });

    beforeEach(() => {
      fakeAccountView.onStop = () => void order.push('account stop');
      fakeTicket.onStop = () => void order.push('ticket stop');
      fakeOneClose.onStop = () => void order.push('close stop');
    });

    it('is built once, right after the ticket service, and a second init does not build another', () => {
      const ticket = fakeTicket.create;
      fakeTicket.create = (o) => {
        order.push('ticket build');
        return ticket(o);
      };
      const account = fakeAccountView.create;
      fakeAccountView.create = (o) => {
        order.push('account build');
        return account(o);
      };
      begin();
      expect(fakeAccountView.builds).toEqual([]); // not before init
      init();
      expect(fakeAccountView.builds).toHaveLength(1);
      expect(order).toEqual(['reconciler start', 'gateway build', 'ticket build', 'account build']);
      init();
      expect(fakeAccountView.builds).toHaveLength(1);
    });

    it('is given the same store as the ticket service, and the options the view reads', () => {
      begin();
      init();
      expect(built().ledger).toBe(ledgerStub);
      expect(built().ledger).toBe(fakeTicket.builds[0]!.ledger);
      expect(Object.keys(built()).sort()).toEqual(['account', 'balance', 'funding', 'ledger', 'log', 'onFundingChanged', 'onOrdersChanged', 'onReady', 'positions', 'ready', 'restingOrders', 'watchBalance']);
    });

    describe('its readiness', () => {
      it('says what is ready now, asked at each use: the ledger as the store says it and the read key as the account keys hold it', () => {
        begin();
        init();
        expect(built().ready!()).toEqual({ ledger: true, readKey: false });
        control.deliver({ type: 'keys', read: KEY, trading: null });
        expect(built().ready!()).toEqual({ ledger: true, readKey: true });
        ledgerReady = false;
        expect(built().ready!()).toEqual({ ledger: false, readKey: true });
        control.deliver({ type: 'keys', read: null, trading: null });
        expect(built().ready!()).toEqual({ ledger: false, readKey: false });
      });

      it('says the ledger is not ready when the store cannot say', () => {
        begin();
        init();
        ledgerStub.isReady = () => {
          throw new Error('no answer for KXSECRET-1');
        };
        expect(built().ready!().ledger).toBe(false);
      });

      it('calls each listener on the ledger\'s ready lines and on a keys message, and on nothing else', () => {
        begin();
        init();
        let calls = 0;
        built().onReady!(() => void (calls += 1));
        ledgerSays!('ledger: worker started');
        ledgerSays!('worker started');
        expect(calls).toBe(0);
        ledgerSays!('ledger: ready');
        expect(calls).toBe(1);
        ledgerSays!('ledger: ready again');
        expect(calls).toBe(2);
        control.deliver({ type: 'keys', read: KEY, trading: null });
        expect(calls).toBe(3);
        control.deliver({ type: 'keys', read: null, trading: null }); // a read key taken away is a change too
        expect(calls).toBe(4);
      });

      it('calls a listener after the new keys are in place', () => {
        begin();
        init();
        const seen: boolean[] = [];
        built().onReady!(() => void seen.push(built().ready!().readKey));
        control.deliver({ type: 'keys', read: KEY, trading: null });
        control.deliver({ type: 'keys', read: null, trading: null });
        expect(seen).toEqual([true, false]);
      });

      it('does not call a keys message before init or after the shutdown began, as the keys message is ignored then', async () => {
        begin();
        init();
        let calls = 0;
        built().onReady!(() => void (calls += 1));
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        control.deliver({ type: 'keys', read: KEY, trading: null });
        ledgerSays!('ledger: ready');
        expect(calls).toBe(0);
      });

      it('calls every listener though one throws, and not one after its release', () => {
        begin();
        init();
        const calls: string[] = [];
        built().onReady!(() => {
          calls.push('first');
          throw new Error('listener failed for KXSECRET-1');
        });
        const release = built().onReady!(() => void calls.push('second'));
        built().onReady!(() => void calls.push('third'));
        ledgerSays!('ledger: ready');
        expect(calls).toEqual(['first', 'second', 'third']);
        release();
        control.deliver({ type: 'keys', read: KEY, trading: null });
        expect(calls).toEqual(['first', 'second', 'third', 'first', 'third']);
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });
    });

    it("gives it the account keys' account, asked at each read", () => {
      begin();
      init();
      expect(built().account()).toBeUndefined();
      control.deliver({ type: 'keys', read: null, trading: null, subaccount: 7 });
      expect(built().account()).toBe(7);
      control.deliver({ type: 'keys', read: null, trading: null, subaccount: 63 });
      expect(built().account()).toBe(63);
    });

    it('sends its lines to main as they are', () => {
      begin();
      init();
      built().log('account: a line');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'account: a line' });
    });

    describe('its positions read', () => {
      const POSITIONS = [{ sentinel: 'a position' }];
      const positionsRest = () => {
        const calls: unknown[][] = [];
        const client = {
          positionsAll: async (...args: unknown[]) => {
            calls.push(args);
            return POSITIONS;
          },
        };
        return { client, calls };
      };
      const beginWith = (client: unknown): void => begin({ createKalshiRest: () => ({ client: client as never, limiter: REST_LIMITER as never }) });

      it('reads every page of the given account with the read key at the background priority', async () => {
        const rest = positionsRest();
        beginWith(rest.client);
        init();
        control.deliver({ type: 'keys', read: KEY, trading: null });
        expect(await built().positions(7)).toBe(POSITIONS);
        expect(rest.calls).toHaveLength(1);
        const [auth, account, priority] = rest.calls[0]! as [{ keyId: string }, number, unknown];
        expect(auth.keyId).toBe(KEY.keyId);
        expect(account).toBe(7);
        expect(priority).toBe(Priority.Background);
      });

      it('rejects, without calling the REST client, when there is no read key, and again once it is cleared', async () => {
        const rest = positionsRest();
        beginWith(rest.client);
        init();
        await expect(built().positions(0)).rejects.toThrow();
        control.deliver({ type: 'keys', read: KEY, trading: null });
        await built().positions(0);
        control.deliver({ type: 'keys', read: null, trading: null });
        await expect(built().positions(0)).rejects.toThrow();
        expect(rest.calls).toHaveLength(1);
      });
    });

    describe("Kalshi's resting orders of the account (`restingOrders`)", () => {
      it('reads every page, the account named and no market, resting only, following the cursor', async () => {
        const l = listing([page(['A', 'B'], 'c1'), page(['C'], 'c2'), page(['D'])]);
        beginListing(l.client);
        init();
        expect((await built().restingOrders(7)).map((o) => o.orderId)).toEqual(['A', 'B', 'C', 'D']);
        expect(l.queries).toHaveLength(3);
        for (const q of l.queries) {
          expect(q.status).toBe('resting');
          expect(q.subaccount).toBe(7);
          expect('ticker' in q).toBe(false);
        }
        expect('cursor' in l.queries[0]!).toBe(false);
        expect(l.queries[1]!.cursor).toBe('c1');
        expect(l.queries[2]!.cursor).toBe('c2');
      });

      it('counts an order a page repeats once', async () => {
        const l = listing([page(['A', 'B'], 'c1'), page(['B', 'C'])]);
        beginListing(l.client);
        init();
        expect((await built().restingOrders(0)).map((o) => o.orderId)).toEqual(['A', 'B', 'C']);
      });

      it('reads ten pages at most: an eleventh page is not asked, and the read rejects', async () => {
        const l = listing((_q, call) => page([`O${call}`], `c${call}`));
        beginListing(l.client);
        init();
        await expect(built().restingOrders(0)).rejects.toThrow();
        expect(l.queries).toHaveLength(10);
      });

      it('reads a list that ends on the tenth page', async () => {
        const l = listing((_q, call) => page([`O${call}`], call === 9 ? '' : `c${call}`));
        beginListing(l.client);
        init();
        expect(await built().restingOrders(0)).toHaveLength(10);
      });

      it.each([
        ['a failed read', [page(['A'], 'c1'), { kind: 'failed', code: 'http' }]],
        ['a throw', [page(['A'], 'c1'), new Error('boom for KXSECRET-1')]],
        ['an order that did not parse', [page(['A'], '', 1)]],
        ['a cursor that repeats', [page(['A'], 'c1'), page(['B'], 'c1')]],
      ] as [string, (Read | Error)[]][])('rejects on %s', async (_name, answers) => {
        const l = listing(answers);
        beginListing(l.client);
        init();
        await expect(built().restingOrders(0)).rejects.toThrow();
      });
    });

    describe('what it hears of the private feed (`onOrdersChanged`)', () => {
      it('tells a listener each fill and each order update, and not the other events', () => {
        begin();
        init();
        let heard = 0;
        built().onOrdersChanged(() => (heard += 1));
        emitAll({ kind: 'fill', fill: { ticker: T, tsMs: 1 }, raw: '{}' });
        emitAll({ kind: 'order', order: { ticker: 'KXTEST-2', fillCount: 0, lastUpdatedTsMs: 1 } });
        emitAll({ kind: 'state', state: 'live' });
        emitAll({ kind: 'stream-start', channel: 'fill' });
        expect(heard).toBe(2);
      });

      it('stops telling one that was released, and goes on when a listener throws, feeding the ticket and the guard as before', () => {
        begin();
        init();
        const a: number[] = [];
        const ticket: (string | undefined)[] = [];
        fakeTicket.builds[0]!.onOrdersChanged((t) => ticket.push(t));
        built().onOrdersChanged(() => {
          throw new Error('listener failed for KXSECRET-1');
        });
        const releaseA = built().onOrdersChanged(() => a.push(1));
        emitAll({ kind: 'fill', fill: { ticker: T, tsMs: 1 }, raw: '{}' });
        releaseA();
        emitAll({ kind: 'fill', fill: { ticker: 'KXTEST-2', tsMs: 1 }, raw: '{}' });
        expect(a).toEqual([1]);
        expect(ticket).toEqual([T, 'KXTEST-2']);
        expect(fakeFlip.afterFills).toEqual([T, 'KXTEST-2']);
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });

      it('tells nothing once the core is stopped', async () => {
        begin();
        init();
        let heard = 0;
        built().onOrdersChanged(() => (heard += 1));
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        emitAll({ kind: 'fill', fill: { ticker: T, tsMs: 1 }, raw: '{}' });
        expect(heard).toBe(0);
      });
    });

    it('builds none in a simulated run', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      begin();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      expect(fakeAccountView.builds).toEqual([]);
    });

    it('builds none without a gateway (no ledger)', () => {
      begin({ startLedger: undefined });
      init();
      expect(fakeAccountView.builds).toEqual([]);
    });

    it('is built all the same when the Close could not be built: it reads and never places', () => {
      fakeOneClose.throwOnBuild = true;
      begin();
      init();
      expect(fakeTicket.builds).toEqual([]);
      expect(fakeAccountView.builds).toHaveLength(1);
    });

    it('is built all the same when the ticket could not be built', () => {
      fakeTicket.throwOnBuild = true;
      begin();
      init();
      expect(fakeAccountView.builds).toHaveLength(1);
    });

    it('says one fixed line, never the error, when the builder throws, and the ticket, the Close and the gateway still stand', () => {
      fakeAccountView.throwOnBuild = true;
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeOneClose.builds).toHaveLength(1);
      expect(fakeTicket.builds).toHaveLength(1);
      expect(fakeGateway.lookUpOpens).toBe(1);
      expect(diagnostics().filter((d) => d === FAILED)).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      expect(exit).not.toHaveBeenCalled();
    });

    describe('stopping it', () => {
      it('stops it once in the shutdown, with the ticket and ahead of the Close, however often the shutdown is asked', async () => {
        begin();
        init();
        expect(fakeAccountView.stops).toBe(0);
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
        expect(fakeAccountView.stops).toBe(1);
        expect(order.slice(0, 5)).toEqual(['reconciler start', 'gateway build', 'ticket stop', 'account stop', 'close stop']);
      });

      it('goes on stopping the rest when it cannot stop, saying it without the error', async () => {
        fakeAccountView.throwOnStop = true;
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(fakeOneClose.stops).toBe(1);
        expect(fakeGateway.stops).toBe(1);
        expect(logs).toContain('the account view could not be stopped cleanly');
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });
    });

    describe('on the data channel', () => {
      const answerTo = async (port: FakePort, id: number) => {
        await until(() => port.posted.some((m) => 'id' in m && m.id === id), `the answer to ${id}`);
        return port.posted.find((m) => 'id' in m && m.id === id);
      };

      it('answers a subscription with the error before init, and starts it on the service once it is built', async () => {
        begin();
        const port = attach();
        port.send({ type: 'account-subscribe', id: 1 });
        expect(await answerTo(port, 1)).toEqual({ type: 'error', id: 1, message: 'the account view is not available' });
        init();
        let pushed: ((v: never) => void) | undefined;
        fakeAccountView.services[0]!.subscribe = (push) => {
          pushed = push as never;
          return () => undefined;
        };
        port.send({ type: 'account-subscribe', id: 2 });
        await until(() => pushed !== undefined, 'the subscription');
        pushed!({ account: 0 } as never);
        expect(await answerTo(port, 2)).toEqual({ type: 'account-state', id: 2, state: { account: 0 } });
      });

      it('answers with the error when the account view could not be built', async () => {
        fakeAccountView.throwOnBuild = true;
        begin();
        init();
        const port = attach();
        port.send({ type: 'account-subscribe', id: 1 });
        expect(await answerTo(port, 1)).toEqual({ type: 'error', id: 1, message: 'the account view is not available' });
      });

      it('never reaches the stopped service once the shutdown is complete', async () => {
        begin();
        init();
        const port = attach();
        let calls = 0;
        fakeAccountView.services[0]!.subscribe = () => (calls++, () => undefined);
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        port.send({ type: 'account-subscribe', id: 1 });
        await new Promise((r) => setTimeout(r, 20));
        expect(calls).toBe(0);
      });
    });
  });
});

// The kill switch's sweep (step 9d-ii, KaDesk's decision 45 points 5 and 6): built once in a real run beside the gateway, started when the latch turns set (and
// at its build when improvedbroccoli is latched), and stopped in the shutdown's synchronous step after the quit's wait. The sweep is a stand-in here:
// `kill-switch/` has its own tests.
describe("the kill switch's sweep (step 9d-ii)", () => {
  const KEY = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-000S', pem: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  const COMMITTED = { sentinel: 'the committed order' };
  const CUT_LINE = 'kill switch: the sweep was cut short by the quit; check Kalshi for resting orders';
  const BUILD_FAILED = 'kill switch: the sweep could not be set up';
  const START_FAILED = 'kill switch: the sweep could not be started';

  /** Events across the stand-ins, in order. */
  let order: string[];
  /** The steps the tracker stand-in was given; the calls of the REST client's `userDataTimestamp`; the ledger's reads; the quit's timers. */
  let recorded: unknown[];
  let restCalls: unknown[][];
  let getOrderCalls: string[];
  let timers: { fn: () => void; ms: number }[];
  /** What the write queue's `capacity()` answers. */
  let capacity: number;
  /** The clock the REST client's builder was given (a real run's). */
  let clock: ClockOffset | undefined;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const latch = (latched: unknown) => control.deliver({ type: 'latch', latched });
  const stopsInOrder = (): string[] => order.filter((e) => e === 'sweep stop' || e === 'gateway stop' || e === 'writer stop');
  const sweepOf = (n = 0) => fakeSweep.sweeps[n]!;

  beforeEach(() => {
    order = [];
    recorded = [];
    restCalls = [];
    getOrderCalls = [];
    timers = [];
    capacity = 10;
    clock = undefined;
    fakeGateway.onStop = () => void order.push('gateway stop');
    fakeSweep.onCall = (call) => void order.push(`sweep ${call}`);
  });

  const restClient = {
    userDataTimestamp: async (...args: unknown[]) => {
      restCalls.push(args);
      return 1_700_000_000_000;
    },
  };
  const ledgerStub = {
    begin: () => undefined,
    record: () => undefined,
    isReady: () => true,
    pending: () => 0,
    getOrder: (key: string) => {
      getOrderCalls.push(key);
      return Promise.resolve(COMMITTED);
    },
    stop: async () => void order.push('ledger stop'),
  } as unknown as LedgerServiceLike;

  /** The core with the ledger, the tracker, the REST client and the write queue stand-ins, and `setTimer` collecting the quit's wait in `timers`. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({
      startLedger: () => ledgerStub,
      startOrderTracker: () => ({
        onPrivate: () => undefined,
        record: (steps) => void recorded.push(steps),
        pending: () => 0,
        holds: () => false,
        stop: () => void order.push('tracker stop'),
      }),
      createKalshiRest: (o) => {
        clock = o.clock;
        return { client: restClient as never, limiter: REST_LIMITER as never };
      },
      createPriorityWriter: () => ({ stop: () => void order.push('writer stop'), capacity: () => capacity }) as never,
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      ...over,
    });

  describe('building it', () => {
    it("builds it once in a real run, with the order client and the ledger, not before init, and a second init is ignored", () => {
      begin();
      expect(fakeSweep.builds).toEqual([]);
      init();
      expect(fakeSweep.builds).toHaveLength(1);
      expect(fakeSweep.builds[0]!.orders).toBe(ORDER_CLIENT);
      expect(fakeSweep.builds[0]!.ledger).toBe(ledgerStub);
      init();
      expect(fakeSweep.builds).toHaveLength(1);
      expect(fakeGateway.builds).toHaveLength(1);
    });

    it("gives it the account keys' account, asked at each round: the subaccount from main, 0 when none, none when it is invalid (step 12b)", () => {
      begin();
      init();
      const { account } = fakeSweep.builds[0]!;
      expect(account()).toBeUndefined(); // before the first keys message
      control.deliver({ type: 'keys', read: null, trading: null, subaccount: 7 });
      expect(account()).toBe(7);
      control.deliver({ type: 'keys', read: null, trading: null });
      expect(account()).toBe(0);
      control.deliver({ type: 'keys', read: null, trading: null, subaccount: 0 });
      expect(account()).toBeUndefined();
    });

    it("gives it the primary account (0) in production when the keys message names no subaccount, and the subaccount when it does (KaDesk's decision 59)", () => {
      begin();
      init({ environment: 'production' });
      const { account } = fakeSweep.builds[0]!;
      control.deliver({ type: 'keys', read: null, trading: null });
      expect(account()).toBe(0);
      control.deliver({ type: 'keys', read: null, trading: null, subaccount: 12 });
      expect(account()).toBe(12);
    });

    it("gives it the tracker's `record`: the steps go to the tracker as they are", () => {
      begin();
      init();
      const steps = [{ sentinel: 'a step' }] as never;
      fakeSweep.builds[0]!.record(steps);
      expect(recorded).toEqual([steps]);
      expect(recorded[0]).toBe(steps);
    });

    it("sends the sweep's lines to main as they are", () => {
      begin();
      init();
      fakeSweep.builds[0]!.log("kill switch: sweep: nothing of improvedbroccoli's rests");
      expect(diagnostics()).toContain("kill switch: sweep: nothing of improvedbroccoli's rests");
    });

    it("gives it a batch size of the write queue's capacity over a cancel's cost, read at each call, and at least 1", () => {
      begin();
      init();
      const { batchSize } = fakeSweep.builds[0]!;
      capacity = 10;
      expect(batchSize()).toBe(5);
      capacity = 11;
      expect(batchSize()).toBe(5);
      capacity = 3;
      expect(batchSize()).toBe(1);
      capacity = 1;
      expect(batchSize()).toBe(1);
      capacity = 0;
      expect(batchSize()).toBe(1);
      capacity = 40;
      expect(batchSize()).toBe(20);
    });

    it("gives it a `latched` that reads the latch at each call: set only for a plain true", () => {
      begin();
      init({ latched: false });
      const { latched } = fakeSweep.builds[0]!;
      expect(latched()).toBe(false);
      latch(true);
      expect(latched()).toBe(true);
      latch(false);
      expect(latched()).toBe(false);
      latch('false'); // not a boolean: latched
      expect(latched()).toBe(true);
    });

    it("gives it the ledger whole, so its `getOrder` reads the store's order for a key (C4)", async () => {
      begin();
      init();
      const { ledger } = fakeSweep.builds[0]!;
      await expect(ledger.getOrder('some-key')).resolves.toBe(COMMITTED);
      expect(getOrderCalls).toEqual(['some-key']);
    });

    describe('its order groups (C4)', () => {
      it("are init's groups, as a list of IDs, read at each call", () => {
        begin();
        init({ groups: ['g-old', 'g-new'] });
        const { groupIds } = fakeSweep.builds[0]!;
        expect(groupIds()).toEqual(['g-old', 'g-new']);
        expect(groupIds()).toEqual(['g-old', 'g-new']);
      });

      it('are none when init has no groups', () => {
        begin();
        init();
        expect(fakeSweep.builds[0]!.groupIds()).toEqual([]);
      });

      it('are none for a groups value that is not a list', () => {
        begin();
        init({ groups: 'not a list' });
        expect(fakeSweep.builds[0]!.groupIds()).toEqual([]);
      });

      it("leave out what is not a non-empty string and repeats", () => {
        begin();
        init({ groups: ['g1', 7, '', null, 'g1', 'g2'] });
        expect(fakeSweep.builds[0]!.groupIds()).toEqual(['g1', 'g2']);
      });

      it('add the groups the keeper reports to main during the run, without repeats, newest last', () => {
        begin();
        init({ groups: ['g-old'] });
        const { groupIds } = fakeSweep.builds[0]!;
        const keeper = fakeKeeper.builds[0]!;
        keeper.report('g-new', 0);
        expect(groupIds()).toEqual(['g-old', 'g-new']);
        keeper.report('g-newer', 0, ['g-new']);
        keeper.report('g-old', 0); // already held
        expect(groupIds()).toEqual(['g-old', 'g-new', 'g-newer']);
      });

      it("include every slot's saved group, and go on when the keepers throw", () => {
        const orig = fakeKeeper.create;
        let throws = false;
        fakeKeeper.create = (o) => ({
          ...orig(o),
          orderGroupIds: () => {
            if (throws) throw new Error('no group for KXSECRET-1');
            return ['g-saved-0', 'g-saved-2', 'g-saved-3'];
          },
        });
        begin();
        init({ groups: ['g-old', 'g-saved-2'] });
        const { groupIds } = fakeSweep.builds[0]!;
        expect(groupIds()).toEqual(['g-old', 'g-saved-2', 'g-saved-0', 'g-saved-3']); // all three slots' groups, no repeats
        throws = true;
        expect(groupIds()).toEqual(['g-old', 'g-saved-2']);
      });

      it('hold at most 100 IDs, the newest', () => {
        begin();
        init({ groups: ['g-old'] });
        for (let i = 0; i < 120; i++) fakeKeeper.builds[0]!.report(`g-${i}`, 0);
        const ids = fakeSweep.builds[0]!.groupIds();
        expect(ids.length).toBeLessThanOrEqual(100);
        expect(ids[ids.length - 1]).toBe('g-119');
        expect(ids).not.toContain('g-0');
      });

      it('hold exactly 100 of more than 100 held, dropping the oldest (init\'s first) and keeping the keeper\'s newest', () => {
        const held = Array.from({ length: 120 }, (_, i) => `g-${i}`);
        begin();
        init({ groups: held });
        const { groupIds } = fakeSweep.builds[0]!;
        expect(groupIds()).toHaveLength(100); // 120 held, the 20 oldest dropped
        expect(groupIds()).toEqual(held.slice(-100));
        fakeKeeper.builds[0]!.report('r-1', 0);
        fakeKeeper.builds[0]!.report('r-2', 0);
        const ids = groupIds();
        expect(ids).toHaveLength(100);
        expect(ids).toEqual([...held.slice(-98), 'r-1', 'r-2']);
        expect(ids).not.toContain('g-0');
        expect(ids).not.toContain('g-21');
        expect(ids[0]).toBe('g-22');
      });
    });

    it("gives it Kalshi's clock offset, undefined until it is measured", () => {
      begin();
      init();
      const { offsetMs } = fakeSweep.builds[0]!;
      expect(offsetMs()).toBeUndefined();
      expect(clock).toBeDefined();
      clock!.observe('Mon, 16 Nov 2026 12:00:00 GMT', 1_000, 1_000);
      expect(offsetMs()).toBe(Date.parse('Mon, 16 Nov 2026 12:00:00 GMT') + 500 - 1_000);
    });

    it("gives it Kalshi's user-data timestamp, read with the read key at the order path's priority, and rejecting without a key", async () => {
      begin();
      init();
      const { userDataTimestamp } = fakeSweep.builds[0]!;
      await expect(userDataTimestamp()).rejects.toThrow();
      expect(restCalls).toEqual([]);
      control.deliver({ type: 'keys', read: KEY, trading: null });
      await expect(userDataTimestamp()).resolves.toBe(1_700_000_000_000);
      expect(restCalls).toHaveLength(1);
      const [auth, priority] = restCalls[0]! as [{ keyId: string }, unknown];
      expect(auth.keyId).toBe(KEY.keyId);
      expect(priority).toBe(Priority.Orders);
      control.deliver({ type: 'keys', read: null, trading: null });
      await expect(userDataTimestamp()).rejects.toThrow();
      expect(restCalls).toHaveLength(1);
    });

    it('is not built in a simulated run, though the order client is', async () => {
      const sim = { environment: 'production', fetch: vi.fn(async () => ({ sentinel: 'the simulated answer' })) } as unknown as SyntheticKalshi;
      fakeLive.simulatedRestImpl = async () => sim;
      begin();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      await settle();
      expect(fakeSweep.builds).toEqual([]);
      expect(fakeGateway.builds).toEqual([]);
    });

    it.each([
      ['no ledger', { startLedger: undefined }],
      ['no tracker', { startOrderTracker: () => { throw new Error('no tracker for KXSECRET-1'); } }],
      ['no order client', { createOrderClient: () => { throw new Error('no client for KXSECRET-1'); } }],
      ['no REST client', { createKalshiRest: () => { throw new Error('no REST for KXSECRET-1'); } }],
      // The builders give back nothing (a stand-in that breaks its contract): every part is checked on its own, not inferred from another.
      ['no order client (its builder gives none)', { createOrderClient: () => undefined as never }],
      ['no write queue (its builder gives none)', { createPriorityWriter: () => undefined as never }],
    ] as [string, Partial<CoreDeps>][])('is not built with %s, and the core goes on', (_name, over) => {
      begin(over);
      init({ latched: true });
      expect(fakeSweep.builds).toEqual([]);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });

    it('is not built with no ledger though the tracker, the REST client and the latch state exist (the ledger was dropped for not hearing the private feed)', () => {
      fakeLive.throwOnPrivateListen = true; // the ledger is stopped and dropped; the tracker built for it stays
      begin({ storageWorkerPath: 'storage-worker.cjs', startStorage: () => ({ service: { api: {} } as never, stop: async () => undefined }) });
      init({ latched: true });
      expect(diagnostics()).toContain('ledger: could not listen to the private feed');
      expect(fakeOrders.clients).toHaveLength(1); // the order client and its write queue were built all the same
      expect(fakeSweep.builds).toEqual([]);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });

    it('says one fixed line when the builder throws, builds none, and the gateway is built all the same', () => {
      fakeSweep.throwOnBuild = true;
      begin();
      init({ latched: true });
      expect(diagnostics().filter((d) => d === BUILD_FAILED)).toHaveLength(1);
      expect(fakeSweep.sweeps).toEqual([]);
      expect(fakeGateway.builds).toHaveLength(1);
      latch(false);
      latch(true);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });
  });

  describe('starting it', () => {
    it('starts it at the build when improvedbroccoli starts latched, once', () => {
      begin();
      init({ latched: true });
      expect(sweepOf().starts).toBe(1);
      latch(true); // no change
      expect(sweepOf().starts).toBe(1);
    });

    it('does not start it at the build when improvedbroccoli starts not latched', () => {
      begin();
      init({ latched: false });
      expect(fakeSweep.builds).toHaveLength(1);
      expect(sweepOf().starts).toBe(0);
    });

    it('starts it each time the latch turns set, and not when the latch clears or does not change', () => {
      begin();
      init({ latched: false });
      latch(true);
      expect(sweepOf().starts).toBe(1);
      latch(true);
      expect(sweepOf().starts).toBe(1);
      latch(false);
      expect(sweepOf().starts).toBe(1);
      latch(false);
      expect(sweepOf().starts).toBe(1);
      latch(true);
      expect(sweepOf().starts).toBe(2);
    });

    it('does not start it when the latch clears from a start latched', () => {
      begin();
      init({ latched: true });
      latch(false);
      expect(sweepOf().starts).toBe(1);
    });

    it('starts it for a value that is not a boolean, which latches', () => {
      begin();
      init({ latched: false });
      latch('yes');
      expect(sweepOf().starts).toBe(1);
    });

    it('halts it when the latch clears (C6), once for each change, and not when the latch turns set or does not change', () => {
      begin();
      init({ latched: true });
      expect(sweepOf().halts).toBe(0);
      latch(true); // no change
      expect(sweepOf().halts).toBe(0);
      latch(false);
      expect(sweepOf().halts).toBe(1);
      expect(sweepOf().stops).toBe(0); // a halt is not the end: the next latch starts a fresh sweep
      latch(false); // no change
      expect(sweepOf().halts).toBe(1);
      latch(true);
      expect(sweepOf().halts).toBe(1);
      expect(sweepOf().starts).toBe(2);
      latch(false);
      expect(sweepOf().halts).toBe(2);
      expect(order.filter((e) => e === 'sweep start' || e === 'sweep halt')).toEqual(['sweep start', 'sweep halt', 'sweep start', 'sweep halt']);
    });

    it('does not halt it for a clear that is refused (a latch of false after the shutdown began), or from a start that was not latched', async () => {
      begin();
      init({ latched: false });
      expect(sweepOf().halts).toBe(0);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      latch(false);
      expect(sweepOf().halts).toBe(0);
    });

    it('says one fixed line when a halt throws, and the core goes on', () => {
      begin();
      init({ latched: true });
      sweepOf().throwOnHalt = true;
      expect(() => latch(false)).not.toThrow();
      expect(sweepOf().halts).toBe(1);
      expect(logs.filter((l) => l === 'the sweep could not be halted cleanly')).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      latch(true);
      expect(sweepOf().starts).toBe(2);
    });

    it('starts it at the build only after the sweep is stored, so a start that asks `sweeping` finds it', () => {
      begin();
      init({ latched: true });
      expect(order).toContain('sweep start');
      expect(fakeSweep.sweeps).toHaveLength(1);
    });

    it('says one fixed line when a start throws, at the build or on a latch change, and the core and the other listeners go on', () => {
      begin();
      init({ latched: true });
      expect(diagnostics()).not.toContain(START_FAILED);
      sweepOf().throwOnStart = true;
      latch(false);
      expect(() => latch(true)).not.toThrow();
      expect(diagnostics().filter((d) => d === START_FAILED)).toHaveLength(1);
      expect(sweepOf().starts).toBe(2);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });

    it('says the fixed line, and keeps the sweep, when the start at the build throws', () => {
      const orig = fakeSweep.create;
      fakeSweep.create = (o) => {
        const s = orig(o);
        return {
          ...s,
          start: () => {
            s.start();
            throw new Error('start failed for KXSECRET-1');
          },
        };
      };
      begin();
      init({ latched: true });
      expect(diagnostics().filter((d) => d === START_FAILED)).toHaveLength(1);
      expect(diagnostics()).not.toContain(BUILD_FAILED);
      expect(sweepOf().starts).toBe(1);
      latch(false);
      latch(true); // the sweep is still listening
      expect(sweepOf().starts).toBe(2);
    });
  });

  describe('stopping it', () => {
    it('stops it in the synchronous step, first, ahead of the gateway and the order writer, once', async () => {
      begin();
      init({ latched: false });
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(sweepOf().stops).toBe(1);
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
    });

    it('does not wait for a sweep when the latch is not set, even one under way', async () => {
      begin();
      init({ latched: false });
      sweepOf().sweeping = true;
      sweepOf().current = new Promise<void>(() => undefined);
      control.deliver({ type: 'shutdown' });
      expect(sweepOf().stops).toBe(1); // at once, in the same call
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(timers).toEqual([]);
      expect(diagnostics()).not.toContain(CUT_LINE);
    });

    it('says one line and goes on when the stop throws', async () => {
      begin();
      init();
      sweepOf().throwOnStop = true;
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs.filter((l) => l === 'the sweep could not be stopped cleanly')).toHaveLength(1);
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });

    it('is not started by a latch that turns set after the shutdown, and a sweep is never built after it', async () => {
      begin();
      init({ latched: false });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      latch(true);
      expect(sweepOf().starts).toBe(0);
    });

    it('is not built when the init comes after the shutdown began', async () => {
      begin();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      init();
      expect(fakeSweep.builds).toEqual([]);
    });
  });

  describe('the quit (KaDesk\'s decision 45 point 6)', () => {
    /** The core latched with a sweep under way whose round ends when `end` is called. */
    const underWay = (): { end: () => void } => {
      begin();
      init({ latched: true });
      let end!: () => void;
      sweepOf().sweeping = true;
      sweepOf().current = new Promise<void>((r) => (end = r));
      return { end: () => end() };
    };
    /** The owner's quit: the only one that waits for the sweep (C3). */
    const quit = (): void => control.deliver({ type: 'shutdown', reason: 'user' });

    it('waits for the round, up to the bound, before stopping the gateway and the order writer, then goes on without a line when the sweep has ended', async () => {
      const { end } = underWay();
      quit();
      await settle();
      expect(stopsInOrder()).toEqual([]);
      expect(sweepOf().stops).toBe(0);
      expect(control.count('shutdown-complete')).toBe(0);
      expect(timers.map((t) => t.ms)).toEqual([QUIT_WAIT_MS]);
      sweepOf().sweeping = false;
      end();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      expect(diagnostics()).not.toContain(CUT_LINE);
    });

    it('goes on when the bound passes with the round still running, and says the line, once', async () => {
      underWay();
      quit();
      await settle();
      expect(stopsInOrder()).toEqual([]);
      timers[0]!.fn();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      expect(diagnostics().filter((d) => d === CUT_LINE)).toHaveLength(1);
    });

    it('says the line when the round ends but the sweep is still under way (the next round is armed)', async () => {
      const { end } = underWay();
      quit();
      await settle();
      end(); // sweeping() stays true
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(diagnostics().filter((d) => d === CUT_LINE)).toHaveLength(1);
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
    });

    it('says the line at once, with no wait and no timer, when the sweep is under way with no round running', async () => {
      begin();
      init({ latched: true });
      sweepOf().sweeping = true;
      sweepOf().current = undefined;
      quit();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(timers).toEqual([]);
      expect(diagnostics().filter((d) => d === CUT_LINE)).toHaveLength(1);
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
    });

    it('waits when the latch was set after the start (a latch message), not only when it started latched', async () => {
      begin();
      init({ latched: false });
      latch(true);
      let end!: () => void;
      sweepOf().sweeping = true;
      sweepOf().current = new Promise<void>((r) => (end = r));
      quit();
      await settle();
      expect(stopsInOrder()).toEqual([]);
      sweepOf().sweeping = false;
      end();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('does not wait when the latch was cleared, though a sweep says it is under way', async () => {
      begin();
      init({ latched: true });
      latch(false);
      sweepOf().sweeping = true;
      sweepOf().current = new Promise<void>(() => undefined);
      quit();
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(timers).toEqual([]);
      expect(diagnostics()).not.toContain(CUT_LINE);
    });

    it('does not wait when no sweep is under way, with the latch set', async () => {
      begin();
      init({ latched: true });
      sweepOf().sweeping = false;
      quit();
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(timers).toEqual([]);
      expect(diagnostics()).not.toContain(CUT_LINE);
    });

    it('does not wait when there is no sweep (a build that failed), with the latch set', async () => {
      fakeSweep.throwOnBuild = true;
      begin();
      init({ latched: true });
      quit();
      expect(stopsInOrder()).toEqual(['gateway stop', 'writer stop']);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(timers).toEqual([]);
    });

    it('goes on when the round rejects (a stand-in that breaks its contract), and a second shutdown during the wait gets the same answer without a second wait', async () => {
      begin();
      init({ latched: true });
      let fail!: (err: Error) => void;
      sweepOf().sweeping = true;
      sweepOf().current = new Promise<void>((_, r) => (fail = r));
      quit();
      quit();
      await settle();
      expect(timers).toHaveLength(1);
      expect(stopsInOrder()).toEqual([]);
      sweepOf().sweeping = false;
      fail(new Error('ZZSECRET round text'));
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });

    it('goes on when `sweeping` throws', async () => {
      begin();
      init({ latched: true });
      // A sweep whose `sweeping` throws counts as not under way: no wait.
      Object.defineProperty(sweepOf(), 'sweeping', {
        get() {
          throw new Error('sweeping failed for KXSECRET-1');
        },
      });
      quit();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });

    it('answers a ticket request with the error and never reaches the ticket service while the quit waits for the sweep (ticket-i)', async () => {
      const { end } = underWay();
      const port = attach();
      const service = fakeTicket.services[0]!;
      let calls = 0;
      for (const name of ['preview', 'place', 'cancel', 'close', 'putBack'] as const) service[name] = (async () => (calls++, { kind: 'none' })) as never;
      quit();
      await settle();
      expect(control.count('shutdown-complete')).toBe(0); // the wait is still on: the ticket is not stopped yet, only the shutdown has begun
      expect(fakeTicket.stops).toBe(0);
      const ticker = 'KXTEST-26NOV17-T1';
      const intent = { ticker, side: 'yes', action: 'buy', price: 4_000, count: 100 };
      port.send({ type: 'ticket-preview', id: 1, intent });
      port.send({ type: 'ticket-place', id: 2, intent });
      port.send({ type: 'ticket-cancel', id: 3, orderKey: '123e4567-e89b-12d3-a456-426614174000' });
      port.send({ type: 'ticket-close', id: 4, ticker });
      port.send({ type: 'ticket-put-back', id: 5, ticker });
      await until(() => port.posted.length >= 5, 'the answers');
      expect(calls).toBe(0);
      expect(port.posted).toEqual([1, 2, 3, 4, 5].map((id) => ({ type: 'error', id, message: 'the ticket is not available' })));
      sweepOf().sweeping = false;
      end();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('keeps refusing the work a shutdown refuses while it waits (the clearing of the latch included)', async () => {
      underWay();
      quit();
      await settle();
      latch(false); // the way out of "latched" is never taken while the core stops
      expect(fakeSweep.builds[0]!.latched()).toBe(true);
      sweepOf().sweeping = false;
      timers[0]!.fn();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('uses the real timer when none is given: the bound ends the wait, with the line', async () => {
      vi.useFakeTimers();
      try {
        begin({ setTimer: undefined });
        init({ latched: true });
        sweepOf().sweeping = true;
        sweepOf().current = new Promise<void>(() => undefined);
        quit();
        await vi.advanceTimersByTimeAsync(QUIT_WAIT_MS - 1);
        expect(stopsInOrder()).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
        expect(diagnostics()).toContain(CUT_LINE);
        await vi.advanceTimersByTimeAsync(5_000); // the shutdown's own bound, so the afterEach's wait ends
      } finally {
        vi.useRealTimers();
      }
    });

    describe('the nudge (C2)', () => {
      it('nudges the sweep first, then waits for the round the nudge started', async () => {
        begin();
        init({ latched: true });
        let end!: () => void;
        sweepOf().sweeping = true; // armed between rounds: no round runs
        sweepOf().current = undefined;
        sweepOf().onNudge = () => {
          sweepOf().current = new Promise<void>((r) => (end = r)); // the nudge runs the round now
        };
        quit();
        await settle();
        expect(sweepOf().nudges).toBe(1);
        expect(timers.map((t) => t.ms)).toEqual([QUIT_WAIT_MS]);
        expect(stopsInOrder()).toEqual([]);
        expect(order).toContain('sweep nudge');
        expect(order).not.toContain('sweep stop');
        sweepOf().sweeping = false;
        end();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(order.filter((e) => e === 'sweep nudge' || e === 'sweep stop')).toEqual(['sweep nudge', 'sweep stop']);
        expect(diagnostics()).not.toContain(CUT_LINE);
      });

      it('nudges once, though a second shutdown comes', async () => {
        const { end } = underWay();
        quit();
        quit();
        await settle();
        expect(sweepOf().nudges).toBe(1);
        sweepOf().sweeping = false;
        end();
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
      });

      it('does not nudge when no sweep is under way, though the latch is set', async () => {
        begin();
        init({ latched: true });
        sweepOf().sweeping = false;
        quit();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(sweepOf().nudges).toBe(0);
      });

      it('goes on to wait when the nudge throws, and says nothing of its text', async () => {
        const { end } = underWay();
        sweepOf().throwOnNudge = true;
        quit();
        await settle();
        expect(sweepOf().nudges).toBe(1);
        expect(timers.map((t) => t.ms)).toEqual([QUIT_WAIT_MS]);
        sweepOf().sweeping = false;
        end();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });
    });

    describe("the quit's reason (C3)", () => {
      it.each([
        ['a session end', { reason: 'session-end' }],
        ['no reason', {}],
        ['a reason that is not a string', { reason: 7 }],
        ['a reason that is unknown', { reason: 'other' }],
        ['a reason of the wrong case', { reason: 'USER' }],
      ])('does not wait for the sweep for %s', async (_name, extra) => {
        begin();
        init({ latched: true });
        sweepOf().sweeping = true;
        sweepOf().current = new Promise<void>(() => undefined);
        control.deliver({ type: 'shutdown', ...extra });
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']); // at once, in the same call
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(sweepOf().nudges).toBe(0);
        expect(timers).toEqual([]);
        expect(diagnostics()).not.toContain(CUT_LINE);
      });

      it('waits for the owner\'s quit (`reason: "user"`)', async () => {
        const { end } = underWay();
        control.deliver({ type: 'shutdown', reason: 'user' });
        await settle();
        expect(stopsInOrder()).toEqual([]);
        sweepOf().sweeping = false;
        end();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('ends the wait at once when a second shutdown with a session end arrives during it, says the line, and answers both', async () => {
        underWay();
        quit();
        await settle();
        expect(stopsInOrder()).toEqual([]);
        control.deliver({ type: 'shutdown', reason: 'session-end' });
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
        expect(diagnostics().filter((d) => d === CUT_LINE)).toHaveLength(1); // the sweep was still under way
        expect(sweepOf().nudges).toBe(1);
      });

      it('does not end the wait for a second shutdown that has no reason, a user reason, or comes after the wait is over', async () => {
        const { end } = underWay();
        quit();
        await settle();
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'shutdown', reason: 'user' });
        await settle();
        expect(stopsInOrder()).toEqual([]);
        sweepOf().sweeping = false;
        end();
        await until(() => control.count('shutdown-complete') === 3, 'the answers');
        control.deliver({ type: 'shutdown', reason: 'session-end' }); // the wait is over: nothing to end
        await until(() => control.count('shutdown-complete') === 4, 'the fourth answer');
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      });

      it('does not wait when the first shutdown is a session end, though a user one comes after it', async () => {
        begin();
        init({ latched: true });
        sweepOf().sweeping = true;
        sweepOf().current = new Promise<void>(() => undefined);
        control.deliver({ type: 'shutdown', reason: 'session-end' });
        control.deliver({ type: 'shutdown', reason: 'user' });
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
        expect(timers).toEqual([]);
      });

      it('does not wait on the parent-gone path', async () => {
        let alive = true;
        begin({
          parentProbe: () => {
            if (!alive) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
          },
          parentWatchMs: 10,
        });
        init({ latched: true });
        sweepOf().sweeping = true;
        sweepOf().current = new Promise<void>(() => undefined);
        alive = false;
        await until(() => exit.mock.calls.length > 0, 'the exit');
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
        expect(sweepOf().nudges).toBe(0);
        expect(diagnostics()).not.toContain(CUT_LINE);
      });
    });
  });
});

// A fill the private feed delivers is told to the event views' account reads, so the positions behind "You hold a position in this event" are read again.
describe('a fill and the event views account reads', () => {
  const FILL_EVENT = { kind: 'fill', fill: { tradeId: 'T-9' }, raw: '{"type":"fill"}' } as unknown as PrivateEvent;
  beforeEach(() => {
    accountProbe.fills = 0;
    accountProbe.throwOnFill = false;
  });

  it('tells them of a fill, and of no other private event', () => {
    start();
    init();
    for (const l of fakeLive.privateListeners) void l(FILL_EVENT);
    expect(accountProbe.fills).toBe(1);
    const told = accountProbe.fills;
    for (const e of [{ kind: 'order', order: {} }, { kind: 'stream-start', channel: 'fill' }, { kind: 'state', state: 'live' }]) {
      for (const l of fakeLive.privateListeners) void l(e as unknown as PrivateEvent);
    }
    expect(accountProbe.fills).toBe(told);
  });

  it('is not stopped by their throwing: the other listeners still hear the fill', () => {
    accountProbe.throwOnFill = true;
    start();
    init();
    expect(() => {
      for (const l of fakeLive.privateListeners) void l(FILL_EVENT);
    }).not.toThrow();
    expect(accountProbe.fills).toBe(1);
    expect(logs).toContain('events: the account reads could not be told of a fill');
  });
});
