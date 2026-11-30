import type { EventLiveView, FeedState } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, vi } from 'vitest';
import type { ReadDeps } from '../pricing/reads';
import type { FairMethod } from '../pricing/fair';
import { flushFake } from '../test-support/wait';
import type { AccountReads } from '../value/account-reads';
import { EventLive, type EventLiveOptions, type OwnerProbabilities } from './event-live';
import { depsOf, E1, EVENT, fakeClient, fakeHub, liveBook, RESOLUTIONS, tickerOf } from './fixtures';

// Shared by the event-live-*.test.ts files. SYNTHETIC data only. The hub and the pricing client are fakes; time is vitest's fake
// clock, which the service and the reads both take as their clock.

export const NOW = Date.UTC(2026, 10, 12, 15, 0, 0);
export const TICKERS = E1.map(([k]) => tickerOf(k));

/** Call once at the top of a test file: fake timers, the clock set to `NOW`, real timers again after each test. */
export function useFakeClock(): void {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

/** Lets the reads in flight answer (each runs on promises only). */
export const settle = flushFake;
/** One push interval. */
export const tick = () => vi.advanceTimersByTimeAsync(250);
export const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

export function last(pushes: EventLiveView[]): EventLiveView {
  const v = pushes[pushes.length - 1];
  if (v === undefined) throw new Error('nothing pushed yet');
  return v;
}

/** The owner's store as the service sees it: what `get` answers is set by the test, and `change` tells the listeners. */
export function fakeOwner() {
  const listeners = new Set<(eventTicker: string | null) => void>();
  const s = {
    state: 'ready' as 'loading' | 'ready' | 'failed',
    notice: undefined as 'restored-from-backup' | 'started-empty' | undefined,
    byEvent: new Map<string, { method: FairMethod; values: Map<string, number> }>(),
  };
  const owner: OwnerProbabilities = {
    state: () => s.state,
    notice: () => s.notice,
    get: (e) => s.byEvent.get(e) ?? { method: 'power', values: new Map() },
    onChange: (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
  return { owner, s, listeners, change: (e: string | null) => [...listeners].forEach((l) => l(e)) };
}

type Read<T> = { state: 'reading' | 'read' | 'failed' | 'no-key'; value: T | null; readAt: number | null };

/**
 * The account's reads as the service sees them: what each answers is set by the test, `watch` keeps how many watches
 * are open per event, and `change` tells the listeners.
 */
export function fakeAccount() {
  const listeners = new Set<(eventTicker: string | null) => void>();
  const s = {
    portfolio: { state: 'read', value: 1_200_000_000, readAt: NOW / 1000 } as Read<number>,
    positions: new Map<string, Read<boolean>>(),
    /** The events watched right now, each with how many watches are open. */
    open: new Map<string, number>(),
    watches: 0,
    positionsAsked: [] as string[],
  };
  const account: AccountReads = {
    portfolio: () => s.portfolio,
    positions: (e) => {
      s.positionsAsked.push(e);
      return s.positions.get(e) ?? { state: 'reading', value: null, readAt: null };
    },
    watch: (e) => {
      s.watches += 1;
      s.open.set(e, (s.open.get(e) ?? 0) + 1);
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        const n = (s.open.get(e) ?? 1) - 1;
        if (n === 0) s.open.delete(e);
        else s.open.set(e, n);
      };
    },
    refresh: () => Promise.resolve({ portfolio: 'read' as const, positions: 'read' as const }),
    keyChanged: () => undefined,
    onFill: () => undefined,
    onChange: (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    stop: () => undefined,
  };
  return { account, s, listeners, change: (e: string | null) => [...listeners].forEach((l) => l(e)) };
}

/** The value settings as the service sees them: the test sets `s.current` and `s.read` (whether the settings file has been read; true unless a test says otherwise), and `change` tells the listeners. */
export function fakeSettings() {
  const listeners = new Set<() => void>();
  const s = { current: { bankroll: null, kellyFraction: 0.25, spreadThreshold: 1000, referenceSize: 100, interestRate: 0.035 } as ReturnType<EventLiveOptions['valueSettings']['get']>, read: true };
  const settings: EventLiveOptions['valueSettings'] = {
    get: () => s.current,
    isRead: () => s.read,
    onChange: (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
  return { settings, s, listeners, change: () => [...listeners].forEach((l) => l()) };
}

export function harness(o: { feed?: FeedState; noClient?: boolean; requestTimeMs?: () => number; log?: (line: string) => void } = {}) {
  const hub = fakeHub(o.feed);
  const c = fakeClient();
  let deps: ReadDeps | undefined = o.noClient ? undefined : depsOf(c.client, o.requestTimeMs);
  /** While set, the injected `reads()` throws (a programming error in the core's wiring). */
  let readsThrow = false;
  const ownerStore = fakeOwner();
  const accountStore = fakeAccount();
  const settingsStore = fakeSettings();
  const service = new EventLive({ hub: hub.hub, owner: ownerStore.owner, account: accountStore.account, valueSettings: settingsStore.settings, reads: () => {
      if (readsThrow) throw new Error('the reads could not be given');
      return deps;
    }, resolutions: () => RESOLUTIONS, nowMs: () => Date.now(), pushIntervalMs: 250, log: o.log });
  const pushes: EventLiveView[] = [];
  /** What each subscription (by id) was pushed; `pushes` is the first one's, id 7. */
  const pushesOf = new Map<number, EventLiveView[]>([[7, pushes]]);
  const subscribe = (record = false, id = 7) => {
    const mine = pushesOf.get(id) ?? [];
    pushesOf.set(id, mine);
    return service.subscribe(id, { eventTicker: EVENT, record }, (m) => {
      if (m.type !== 'event-live' || m.id !== id) throw new Error('an unexpected push');
      mine.push(m.view);
    });
  };
  /** A live book on every market the service watches: bids at 10¢, asks at 15¢, 10 contracts each. */
  const books = () => {
    for (const s of [...hub.subs.values()]) hub.live(s.spec.ticker, { book: liveBook([[1000, 1000]], [[1500, 1000]]) });
  };
  return {
    hub,
    c,
    service,
    ownerStore,
    accountStore,
    settingsStore,
    pushes,
    pushesOf,
    subscribe,
    books,
    last: () => last(pushes),
    row: (ticker: string) => last(pushes).markets.find((m) => m.ticker === ticker),
    reads: () => c.count('eventWithMarkets'),
    readTimes: () => c.calls.filter((x) => x.method === 'eventWithMarkets').map((x) => x.at - NOW),
    /** Makes the injected `reads()` throw (or stop throwing). */
    throwOnReads: (on: boolean) => void (readsThrow = on),
    giveClient: () => void (deps = depsOf(c.client, o.requestTimeMs)),
  };
}
