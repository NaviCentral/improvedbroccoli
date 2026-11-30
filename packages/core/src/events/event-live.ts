/**
 * Live data for a whole event: the core's side
 * of `event-subscribe`.
 *
 * **One state per event**. Every subscription to the same event shares one `SharedEvent`: its reads, the applied read,
 * the hub subscriptions and listeners, the past results and the flow windows. A fresh read makes the hub drop live strike values
 * older than the read for every view of the market, so a second state on an older read could stand on a strike the hub has already
 * dropped. A subscription keeps only its own id, its push function and its push coalescing. The shared state is made with the first
 * subscription and released, with every hub hold, timer and listener, when the last one ends. A market is recorded while any
 * subscription of the event asked for it: a subscription that joins or leaves changes the flag, and each market is
 * watched again with the new one (the new hub subscription first, so the market is never unwatched in between).
 *
 * One event state reads the event fresh (`readEventView`: the event, its series, then both fee-change lists), hands the
 * read to the hub (`noteEventRead`, before any `marketInfo`, adapters.ts), and watches every market of it at the feed through a hub
 * subscription of its own, with the book and without bars, so each is a watched market whose lifecycle messages reach the pricing
 * proof. Each subscription pushes the whole view (event-rows.ts) at most every `pushIntervalMs`, and only when it
 * changed; the first push goes at once.
 *
 * **Every re-read goes through `readEventView`**, so the fee changes never go stale behind a newer event row:
 * - after a `created` message for the event, which voids the proof until a read lists the new market;
 * - after a live `event_fee_update`, whose timing the event's fee changes decide;
 * - after a session change (the feed back to `live` after it wasn't: a reconnect or a wake), since the `created` messages sent
 *   meanwhile are lost; the proof stays void until a read made after it, which waits out Kalshi's 5-second cache;
 * - once after markets are watched for the first time, requested at least 5 s after the watch began: lifecycle
 *   messages before a market is watched are dropped, and the read that listed it can be up to 5 s old;
 * - every 30 minutes, so the rows never reach `ROW_MAX_AGE` (an hour).
 * A triggered re-read starts at most once every 5 seconds (Kalshi caches the read for that long). A failed read is tried again
 * after 5 s, doubling to 60 s; until the first read succeeds the view is `failed`, and after it a failed re-read keeps the last
 * good data, which the pricing then judges by its own freshness rules. An event Kalshi says doesn't exist (HTTP 404) is not read
 * again: the view is `not-found`, withdrawn like a view before any read (no rows, sums, proof or live prices), and the event's market
 * watches and trade listeners are released at once, until the subscriptions end (a subscription that joins then tries once more, from
 * nothing: the view is `reading`, and a failure of that read is a first read's).
 *
 * **Stale answers:** reads may overlap. A read that started before a newer one but answers after the newer one's answer was used
 * is dropped whole: it isn't handed to the hub, and its rows, markets and fee changes don't replace the newer ones. Likewise a read
 * that started before one that answered 404 is dropped whenever it answers, even after a join has let the event be read again: its answer describes the
 * event as it was before Kalshi said it isn't there, and nothing would read again to correct it.
 *
 * **A read that fails to apply** (the hub or the pricing core threw) counts as a failed read: it is tried again after
 * the pause, the market holds half made are released, and nothing is left unhandled. A read whose request time isn't a finite
 * number is not used, and counts as failed too.
 *
 * **Net taker flow** starts when a read's markets are first watched: the first read applied to an event that had none, which
 * is its first read, or the first after a join dropped the old one (so a read that fails and is tried again, or the 5 s read gap,
 * never counts as flow). It starts again after a gap in the trade stream (`hub.onTradesMissed`) or when the feed comes back to
 * `live` after it wasn't. `flowWindowSec` counts from the latest start, up to 900, and is 0 while no read is in use. It
 * counts only while the feed is live: a start made while the feed isn't live starts nothing (a first read applied before
 * the feed has been live, say), and when the feed stops being live the window is cleared, so it shows 0 through the outage (the count
 * is kept as it is) and counts again from the moment the feed returns to `live`. No trade can arrive while the feed isn't live.
 *
 * **The end:** unsubscribing (or `stop`) ends the subscription; the last one releases every hub subscription and listener, cancels
 * every timer and stops the read in progress between its requests; a read that answers afterwards is ignored, so
 * nothing pushes or subscribes after the end.
 *
 * **Exception safety:** a state is kept in the service only once `start` has succeeded; a `start` that throws releases what it
 * had registered and passes the error on. The release always completes: the key is forgotten first, and each step in it runs on
 * its own, so one throw from the hub stops nothing else. The log never throws either, so a failing logger can't cut a release
 * short, escape a catch block or reach a timer.
 *
 * **The value layer:** an open event is watched through the account's reads for as long as its shared state
 * lives, whatever its state, so the positions are read for it (and the portfolio value for the whole core). Every build takes the
 * settings and the account's reads as they are at that moment. A change to an event's positions rebuilds that event; a change to
 * the portfolio value or the settings rebuilds every open event, each on its next tick like an owner's change.
 *
 * **The payoff preview:** `payoffSubscribe` attaches to the same shared state as `subscribe`, never asking for recording. Each
 * tick builds the event's parts once (`buildEventParts`: the view and the pricing context), and a payoff subscription pushes
 * `payoff-live` when `buildPayoffView` of its legs, the context, and the settings' interest rate and `settingsRead` differs from
 * its last push. `payoffLegs` replaces the legs for the next tick. The subscription keeps the preset cards' settings beside its legs
 * (`payoffSubscribe` takes them, `payoffPresets` replaces them for the next tick) and passes them to `buildPayoffView`.
 *
 * The clock is the injected `nowMs` everywhere, so tests drive time.
 *
 * `EventHub`, `EventLiveOptions`, `EventLiveService` and the class's constructor, `subscribe` and `stop` are a fixed contract
 * (index.ts and the data channel build against them).
 */
import type { CoreToUi, EventLiveView, FeedState, PayoffLeg, PayoffPresetSpec, PayoffView, Period } from '@improvedbroccoli/protocol';
import { Priority } from '../kalshi/rate-limiter';
import { FRESH_READ_CACHE_MS } from '../live/constants';
import type { EventChange, LiveMarketInfo, LiveTrade } from '../live/hub';
import { noteEventRead } from '../pricing/adapters';
import { CHANGE_MARGIN, type LiveFeeUpdate } from '../pricing/fees';
import type { FairMethod } from '../pricing/fair';
import { pastFailed, PastResultsCache, readEventView, type EventViewReads, type PastResults, type ReadDeps } from '../pricing/reads';
import type { Resolutions } from '../pricing/resolutions';
import type { AccountReads } from '../value/account-reads';
import { buildEventParts, flowWindowSec, FlowWindow, type OwnerInput, type PayoffContext, type ValueSettings } from './event-rows';
import { applyLive, NO_LIVE, type HeldLive } from './live-pricing';
import { buildPayoffView } from './payoff-view';

export type { LiveTrade };

/** The part of `LiveHub` the event service uses, so its tests can pass a fake. `LiveHub` satisfies it. */
export interface EventHub {
  /**
   * A market subscription, as a page's: the service passes `bars: false`, `book: true` and `record` (true while any subscription of
   * the event asked for it), and an id of its own that can't be a page's (a negative number). Pushes are `live` messages, fields
   * absent when unchanged.
   */
  subscribe(id: number, spec: { ticker: string; periodMinutes: Period; book: boolean; bars?: boolean; bookLevels?: number; record?: boolean }, push: (message: CoreToUi) => void): () => void;
  onEventChange(eventTicker: string, listener: (change: EventChange) => void): () => void;
  marketInfo(ticker: string): LiveMarketInfo | undefined;
  onMarketChange(ticker: string, listener: (info: LiveMarketInfo) => void): () => void;
  noteFreshRead(ticker: string, readable: readonly string[], requestedAtMs: number, times?: { openTs: number | null; closeTs: number | null }): void;
  /**
   * The feed's state. A new listener is called at once with the current state, then at every change: the service relies on that first
   * call to learn whether the feed is live when it starts (a hub that doesn't make it would leave the flow window at 0 until a change).
   */
  onFeedState(listener: (state: FeedState, detail: string) => void): () => void;
  /** Every trade of a market while a page (or the service) subscribes to it. Returns the release function. */
  onTrade(ticker: string, listener: (trade: LiveTrade) => void): () => void;
  /**
   * Trades were missed (the feed saw a gap in the trade stream, the same signal that resets the forming bars): the listener is told,
   * so a count built from `onTrade` can start again. A reconnect is told through `onFeedState`. Returns the release.
   */
  onTradesMissed(listener: () => void): () => void;
  /**
   * The feed saw a gap in the lifecycle channel: a `created`, a strike or a price step may have been missed, and Kalshi
   * replays nothing. The listener is told, so the coverage proof can wait for a read made after it. Returns the release.
   */
  onLifecycleMissed(listener: () => void): () => void;
}

/**
 * The part of the owner's probabilities store (value/owner-probabilities.ts) the event service uses, so its tests can pass a
 * fake. The store satisfies it. Values are in tenths of a percent.
 */
export interface OwnerProbabilities {
  state(): 'loading' | 'ready' | 'failed';
  notice(): 'restored-from-backup' | 'started-empty' | undefined;
  get(eventTicker: string): { method: FairMethod; values: ReadonlyMap<string, number> };
  /** `null`: everything may have changed (the file was loaded, or came back from a failure). Returns the way to stop listening. */
  onChange(listener: (eventTicker: string | null) => void): () => void;
}

/** The value layer's settings as the service sees them: the current ones, and a way to hear of a change. */
export interface ValueSettingsSource {
  get(): ValueSettings;
  /** Whether the owner's settings file has been read: until it has, `get` gives the defaults, and the views withhold what the settings size. */
  isRead(): boolean;
  /** Returns the way to stop listening. */
  onChange(listener: () => void): () => void;
}

export interface EventLiveOptions {
  hub: EventHub;
  /** The owner's probabilities and chosen methods: every view carries them, and a change to an open event's pushes its view again. */
  owner: OwnerProbabilities;
  /**
   * The reads Kelly needs: the portfolio value once for the core and the positions per open event. Every view is built
   * from what they hold, an open event is watched through them, and a change to them pushes the views it concerns again.
   */
  account: AccountReads;
  /** The bankroll, Kelly fraction, spread threshold and reference size: they apply to every open event view at once. */
  valueSettings: ValueSettingsSource;
  /** The pricing's reads (the real client, or the fake's HTTP face in synthetic mode); undefined until the core has chosen its client. */
  reads: () => ReadDeps | undefined;
  /** The series' resolutions (the bundled file, with the synthetic entries in synthetic mode). */
  resolutions: () => Resolutions;
  /**
   * Milliseconds. Injectable for tests. Must be the hub's clock (`Date.now`), since `noteFreshRead` compares against it, and the
   * same clock as `ReadDeps.nowMs` (what `reads()` returns): a read's `requestedAtMs` comes from `ReadDeps.nowMs` and is compared
   * here against this clock.
   */
  nowMs?: () => number;
  /** At most this often per subscription. Default 250 ms (4 a second). */
  pushIntervalMs?: number;
  log?: (line: string) => void;
}

/** The event subscriptions, as the data channel sees them. */
export interface EventLiveService {
  subscribe(id: number, spec: { eventTicker: string; record: boolean }, push: (message: CoreToUi) => void): () => void;
  /**
   * A payoff preview of one event: attaches to the event's shared state like `subscribe` (never recording), and pushes
   * `payoff-live` when its view changed. Returns the release function (idempotent).
   */
  payoffSubscribe(id: number, spec: { eventTicker: string; legs: PayoffLeg[]; presets: PayoffPresetSpec[] }, push: (message: CoreToUi) => void): () => void;
  /** Replaces the legs of a payoff subscription; the next tick rebuilds and pushes. An unknown id is ignored. */
  payoffLegs(id: number, legs: PayoffLeg[]): void;
  /** Replaces the preset cards' settings of a payoff subscription; the next tick rebuilds and pushes. An unknown id is ignored. */
  payoffPresets(id: number, presets: PayoffPresetSpec[]): void;
}

/** A triggered re-read starts at most this often after the last read began: Kalshi caches single event reads for 5 s. */
const READ_GAP_MS = FRESH_READ_CACHE_MS;
/** How long after a mark on the price steps is seen a read is asked for: the hub keeps a mark set at or after the read's cutoff, so one more millisecond than the cache. */
const STEPS_READ_DELAY_MS = FRESH_READ_CACHE_MS + 1;
/** An open view re-reads this long after its last good read's request, well inside the hour after which its rows are old. */
export const REFRESH_MS = 30 * 60_000;
/** A failed read is tried again after this, doubling each time up to `RETRY_MAX_MS`. */
export const RETRY_FIRST_MS = 5_000;
export const RETRY_MAX_MS = 60_000;
/** While the core hasn't chosen its client, the read is tried again this soon. */
const NO_CLIENT_RETRY_MS = 1_000;
/** Time alone changes a view (the flow window, a row's age, a scheduled fee change), so it is looked at again at least this often. */
const RECOMPUTE_MS = 1_000;

const errName = (err: unknown): string => (err instanceof Error ? err.name : 'error');

export class EventLive implements EventLiveService {
  private readonly events = new Map<string, SharedEvent>();
  /** The series' past results, kept for the life of the service (read once per run, again at the next ask after a failure), shared with the snapshots. */
  private readonly past = new PastResultsCache({
    reads: () => this.o.reads(),
    arrived: (seriesTicker) => {
      if (this.stopped) return;
      for (const s of this.events.values()) s.pastResultsArrived(seriesTicker);
    },
  });
  private nextHubId = -1;
  private stopped = false;
  /** Told when an event's shared state is created or released (`onOpenEventsChange`). */
  private readonly openListeners = new Set<() => void>();
  /** The live payoff subscriptions by id (`payoffLegs` finds them here). */
  private readonly payoffs = new Map<number, EventSubscription>();
  /** Pushes that threw (a closed port, say), views the pricing couldn't build, and reads that couldn't be applied. */
  pushFailures = 0;
  viewFailures = 0;
  applyFailures = 0;
  /** Steps of a release that threw. */
  releaseFailures = 0;

  /** Stops listening to the owner's store, the account's reads and the settings (`stop`). */
  private readonly ownerRelease: () => void;
  private readonly accountRelease: () => void;
  private readonly settingsRelease: () => void;

  constructor(private readonly o: EventLiveOptions) {
    // For the life of the service: only events with a shared state are told, so a change to an event nobody has open costs nothing.
    this.ownerRelease = o.owner.onChange((eventTicker) => this.ownerChanged(eventTicker));
    // An event's positions changed: that event only. The portfolio value (null) and the settings reach every view, since Kelly's bankroll
    // and every figure's inputs are shared; each rebuilds on its next tick, as an owner's change does.
    this.accountRelease = o.account.onChange((eventTicker) => this.ownerChanged(eventTicker));
    this.settingsRelease = o.valueSettings.onChange(() => this.ownerChanged(null));
  }

  /** The owner's values or method (or the account's reads, or the settings) changed for one event, or (null) for any: the open events it concerns are built and pushed again. */
  private ownerChanged(eventTicker: string | null): void {
    if (this.stopped) return;
    for (const shared of this.events.values()) if (eventTicker === null || shared.eventTicker === eventTicker) shared.ownerChanged();
  }

  /** What every build reads of the account and the settings, taken at the build so a view is never older than its inputs. */
  valueInputsOf(eventTicker: string): {
    valueSettings: ValueSettings;
    settingsRead: boolean;
    account: { portfolio: ReturnType<AccountReads['portfolio']>; positions: ReturnType<AccountReads['positions']> };
  } {
    return { valueSettings: this.o.valueSettings.get(), settingsRead: this.o.valueSettings.isRead(), account: { portfolio: this.o.account.portfolio(), positions: this.o.account.positions(eventTicker) } };
  }

  /** An event view is open: the account starts its reads for it. Returns the way to stop (the reads stop with the last view). */
  watchAccount(eventTicker: string): () => void {
    return this.o.account.watch(eventTicker);
  }

  /** The owner's side of one event, as the views are built from it. */
  ownerOf(eventTicker: string): OwnerInput {
    const { method, values } = this.o.owner.get(eventTicker);
    const notice = this.o.owner.notice();
    return notice === undefined ? { state: this.o.owner.state(), method, values } : { state: this.o.owner.state(), method, notice, values };
  }

  subscribe(id: number, spec: { eventTicker: string; record: boolean }, push: (message: CoreToUi) => void): () => void {
    if (this.stopped) return () => undefined;
    let shared = this.events.get(spec.eventTicker);
    const first = shared === undefined;
    if (shared === undefined) shared = new SharedEvent(this, spec.eventTicker);
    const sub = new EventSubscription(this, shared, id, spec.record, push, null);
    this.attach(shared, first, sub);
    return () => sub.close();
  }

  payoffSubscribe(id: number, spec: { eventTicker: string; legs: PayoffLeg[]; presets: PayoffPresetSpec[] }, push: (message: CoreToUi) => void): () => void {
    if (this.stopped) return () => undefined;
    let shared = this.events.get(spec.eventTicker);
    const first = shared === undefined;
    if (shared === undefined) shared = new SharedEvent(this, spec.eventTicker);
    const sub = new EventSubscription(this, shared, id, false, push, { legs: [...spec.legs], presets: [...spec.presets] });
    sub.onClose = () => {
      if (this.payoffs.get(id) === sub) this.payoffs.delete(id);
    };
    this.attach(shared, first, sub);
    this.payoffs.set(id, sub);
    return () => sub.close();
  }

  payoffLegs(id: number, legs: PayoffLeg[]): void {
    this.payoffs.get(id)?.setLegs([...legs]);
  }

  payoffPresets(id: number, presets: PayoffPresetSpec[]): void {
    this.payoffs.get(id)?.setPresets([...presets]);
  }

  /** How many payoff subscriptions the service still holds by id (for tests: a released one must be gone). */
  payoffCount(): number {
    return this.payoffs.size;
  }

  /** Joins a subscription to the event's shared state, which is kept in the service once its `start` has succeeded. */
  private attach(shared: SharedEvent, first: boolean, sub: EventSubscription): void {
    shared.join(sub);
    if (first) {
      // Kept only once it has started: a start that throws has released what it registered, and leaves nothing here to poison the key.
      shared.start();
      this.events.set(shared.eventTicker, shared);
      this.openChanged();
    }
    sub.start();
  }

  /** Ends every subscription (the core is stopping). */
  stop(): void {
    this.stopped = true;
    this.payoffs.clear();
    this.attempt(this.ownerRelease);
    this.attempt(this.accountRelease);
    this.attempt(this.settingsRelease);
    for (const shared of [...this.events.values()]) shared.closeAll();
    this.events.clear();
    this.openListeners.clear();
  }

  /**
   * The events that have a shared state, that is, the ones open in some event view. The track record's snapshot service
   * takes a snapshot of each of them, so it asks here rather than keeping a second list.
   */
  openEvents(): string[] {
    return [...this.events.keys()];
  }

  /**
   * Tells `cb` when an event's shared state is created or released, so a listener can ask `openEvents` again. A throw from a
   * listener is swallowed: it must not stop a subscription or a release. Returns the way to stop listening.
   */
  onOpenEventsChange(cb: () => void): () => void {
    this.openListeners.add(cb);
    return () => void this.openListeners.delete(cb);
  }

  private openChanged(): void {
    for (const cb of [...this.openListeners]) {
      try {
        cb();
      } catch {
        this.log('event view: a listener of the open events failed');
      }
    }
  }

  // ---- for the event states ----------------------------------------------------------------------------------------------

  get hub(): EventHub {
    return this.o.hub;
  }

  /** The service clock. It must be the same clock as `ReadDeps.nowMs`: `readRequestedAtMs` (from the reads) is compared against it. */
  now(): number {
    return (this.o.nowMs ?? Date.now)();
  }

  get pushIntervalMs(): number {
    return this.o.pushIntervalMs ?? 250;
  }

  reads(): ReadDeps | undefined {
    return this.o.reads();
  }

  resolutions(): Resolutions {
    return this.o.resolutions();
  }

  /**
   * Never throws: the logger posts to the main process, which throws once its port is closed (at shutdown, say). Called from
   * catch blocks, release steps and timer callbacks, a throw here would stop a release halfway or escape into a timer. A line the
   * logger can't take is dropped.
   */
  log(line: string): void {
    try {
      this.o.log?.(line);
    } catch {
      return;
    }
  }

  /** A hub subscription id of the service's own: negative, so it can't be a page's, and never reused. */
  hubId(): number {
    return this.nextHubId--;
  }

  /**
   * One step of an ending state's release: a throw is counted and told (a fixed phrase and the error's name, no tickers), never
   * passed on, so the steps after it still run.
   */
  attempt(step: () => void): void {
    try {
      step();
    } catch (err) {
      this.releaseFailures += 1;
      this.log(`event view: a release step failed (${errName(err)})`);
    }
  }

  forget(shared: SharedEvent): void {
    if (this.events.get(shared.eventTicker) === shared) {
      this.events.delete(shared.eventTicker);
      this.openChanged();
    }
  }

  /**
   * An event state applied a read: the series' past results are read, at background priority, unless they are held or being read.
   * Held results with a failed request are read again, with every applied read of any event of the series, not only
   * when the series is viewed next.
   */
  wantPastResults(seriesTicker: string): void {
    void this.past.read(seriesTicker).result;
  }

  pastResults(seriesTicker: string): PastResults | null {
    return this.past.held(seriesTicker);
  }

  /**
   * The series' past results for the track record's snapshots, from the views' own store, so a series is read once a run whoever
   * asks first (`PastResultsCache.read`): `joined` when the ask found a read in flight.
   */
  pastResultsFor(seriesTicker: string): { joined: boolean; result: Promise<PastResults | null> } {
    return this.past.read(seriesTicker);
  }
}

/** One market of the event, watched at the feed: what the hub pushed, its trades, and the way to stop. */
interface MarketHold {
  held: HeldLive;
  flow: FlowWindow;
  /**
   * Whether the hub's latest info for the market marks its price steps unreadable: a fresh read is asked for once per
   * change of it. A read that could not clear the mark leaves this set while the hub still marks the steps; it is cleared only when
   * the hub's info no longer marks them.
   */
  stepsUnknown: boolean;
  /** When the service last saw the mark on the steps, as the hub re-stamps it with every message that carries it (its clock); meaningful only while `stepsUnknown`. */
  stepsMarkedAtMs: number;
  /** Which hub subscription's pushes count (a market watched again for a new record flag leaves the old one's behind). */
  gen: number;
  /** The record flag the hub subscription was made with. */
  record: boolean;
  /** When the watch began (the service's clock). */
  watchedAtMs: number;
  hubRelease: () => void;
  releases: (() => void)[];
}

/**
 * One `event-subscribe` or one `payoff-subscribe` (`payoff` set): its id, its push function, and its push coalescing. Everything
 * about the event is the shared state's.
 */
class EventSubscription {
  private closed = false;
  /** Told once when the subscription closes. */
  onClose: (() => void) | undefined;
  private seen = -1;
  private lastComputeMs = -Infinity;
  private lastPushed: string | null = null;
  private pushTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly service: EventLive,
    private readonly shared: SharedEvent,
    private readonly id: number,
    readonly record: boolean,
    private readonly push: (message: CoreToUi) => void,
    private readonly payoff: { legs: PayoffLeg[]; presets: PayoffPresetSpec[] } | null,
  ) {}

  /** A payoff subscription's legs changed: the next tick builds and pushes again. */
  setLegs(legs: PayoffLeg[]): void {
    if (this.closed || this.payoff === null) return;
    this.payoff.legs = legs;
    this.seen = -1;
  }

  /** A payoff subscription's preset cards changed: the next tick builds and pushes again. */
  setPresets(presets: PayoffPresetSpec[]): void {
    if (this.closed || this.payoff === null) return;
    this.payoff.presets = presets;
    this.seen = -1;
  }

  start(): void {
    this.pushTimer = setInterval(() => this.tick(), this.service.pushIntervalMs);
    this.pushTimer.unref?.();
    this.flush(); // the state as it is, at once
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pushTimer);
    try {
      this.onClose?.();
    } catch {
      // nothing here may stop the release below
    }
    this.shared.leave(this);
  }

  private tick(): void {
    if (this.closed) return;
    if (this.seen === this.shared.version && this.service.now() - this.lastComputeMs < RECOMPUTE_MS) return;
    this.flush();
  }

  /** Builds the view and pushes it if it differs from the last one pushed. */
  private flush(): void {
    const now = this.service.now();
    this.seen = this.shared.version;
    this.lastComputeMs = now;
    let message: CoreToUi;
    let text: string;
    try {
      if (this.payoff !== null && this.shared.isNotFound()) {
        // "Not found" needs no inputs: a build that throws can't hold back the figures being withdrawn.
        const view = this.shared.payoffViewOf(null, this.payoff.legs, this.payoff.presets);
        message = { type: 'payoff-live', id: this.id, view };
        text = JSON.stringify(view);
      } else {
        const parts = this.shared.buildParts(now);
        if (this.payoff === null) {
          message = { type: 'event-live', id: this.id, view: parts.view };
          text = JSON.stringify(parts.view);
        } else {
          const view = this.shared.payoffViewOf(parts.payoff, this.payoff.legs, this.payoff.presets);
          message = { type: 'payoff-live', id: this.id, view };
          text = JSON.stringify(view);
        }
      }
    } catch (err) {
      this.service.viewFailures += 1;
      this.service.log(`event view: the view could not be built (${errName(err)})`);
      return;
    }
    if (text === this.lastPushed) return;
    try {
      this.push(message);
      this.lastPushed = text; // only after a push that didn't throw, so a failed one is sent again at the next recompute (within a second)
    } catch {
      this.service.pushFailures += 1;
    }
  }
}

/** Everything the subscriptions to one event share. */
class SharedEvent {
  private readonly subs = new Set<EventSubscription>();
  private closed = false;
  /** Set while `closeAll` ends the subscriptions one by one: a leave then doesn't watch the markets again for a changed record flag. */
  private closingAll = false;
  /** Raised at every change a view could show; a subscription pushes again when it moved since its last build. */
  version = 0;
  private state: EventLiveView['state'] = 'reading';
  /** The latest read that succeeded and was used. */
  private reads: EventViewReads | null = null;
  /** Its request time (the hub's clock), against which the session and the `created` messages are judged. */
  private readRequestedAtMs = -Infinity;
  /** Reads started, and the newest one whose good answer was used: an older answer arriving later is dropped. */
  private seq = 0;
  private appliedSeq = 0;
  /**
   * The newest read that answered 404: no answer to it or to any read started before it is used, ever. A flag alone would let
   * a slow older read un-stick `not-found`, or, after a join cleared it, put its older picture back with nothing left to read again.
   */
  private notFoundSeq = 0;
  private lastStartMs = -Infinity;
  /** Failed reads in a row, which sets the pause before the next. */
  private failures = 0;
  /** Kalshi said the event doesn't exist: nothing is read again. */
  private notFound = false;
  private readTimer: ReturnType<typeof setTimeout> | undefined;
  private readDueMs: number | null = null;
  /** Stops the read in progress between its requests when the state ends. */
  private readonly abort = new AbortController();
  private readonly markets = new Map<string, MarketHold>();
  /** Tickers `created` messages named that no read has listed yet, with when each arrived. */
  private readonly created = new Map<string, number>();
  /** The event's live fee updates, in the order received. */
  private feeUpdates: LiveFeeUpdate[] = [];
  private feedLive = false;
  /** When the feed last came back to `live` after it wasn't, or a lifecycle gap was seen; −∞ when neither has happened. */
  private sessionStartMs = -Infinity;
  /**
   * When the net taker flow last started: the first read applied, a gap in the trade stream, or a reconnect, but only while the feed
   * is live (a start while it isn't waits for its return to `live`, which starts again). Null until then, and again whenever the feed
   * stops being live: no trade can arrive meanwhile, so the window must not count time as if it could. Not read before a read is in use.
   */
  private flowStartMs: number | null = null;
  private readonly releases: (() => void)[] = [];

  constructor(
    private readonly service: EventLive,
    readonly eventTicker: string,
  ) {}

  /** Registers the listeners and starts the first read. When it throws, what it registered is released first, and the error goes on. */
  start(): void {
    try {
      const hub = this.service.hub;
      // Watched for as long as the event is open, in whatever state (a failed or not-found event too: the owner may refresh it).
      this.releases.push(this.service.watchAccount(this.eventTicker));
      let initial = true;
      this.releases.push(hub.onFeedState((state) => this.feedState(state, initial)));
      initial = false;
      // Watched before the read is made, so a market created while it is out is told, not lost.
      this.releases.push(hub.onEventChange(this.eventTicker, (change) => this.eventChange(change)));
      this.releases.push(hub.onTradesMissed(() => this.restartFlow()));
      this.releases.push(hub.onLifecycleMissed(() => this.lifecycleMissed()));
      this.startRead();
    } catch (err) {
      this.subs.clear();
      this.release();
      throw err;
    }
  }

  // ---- the subscriptions -------------------------------------------------------------------------------------------------

  join(sub: EventSubscription): void {
    this.subs.add(sub);
    if (this.notFound) {
      // A new subscription asks once more (the event may have been listed since). It starts from nothing: the picture from
      // before the 404 describes an event Kalshi then said isn't there, so it is not shown while the new read is out, and a failure
      // of that read is judged as a first read's, never by falling back to it.
      this.notFound = false;
      this.dropRead();
      this.state = 'reading';
      this.failures = 0;
      this.touch();
      this.wantRead(this.service.now());
    }
    // After the drop above, so the markets the dropped read listed are not watched again with a new flag just to be unwatched: only
    // the ones still held (a `created` message's) are. The new read's markets take the flag as it stands when they are watched.
    this.syncRecord();
  }

  /**
   * Forgets the read in use and what only it made: the state is as it was before any read (a first read's rules apply to the next).
   * The markets it listed are unwatched, as a first read's apply would find none; a market a `created` message named stays watched,
   * for that message, not the read, put it there (the same rule `apply` uses). The flow window starts when the next read is applied.
   */
  private dropRead(): void {
    this.reads = null;
    this.readRequestedAtMs = -Infinity;
    for (const ticker of [...this.markets.keys()]) if (!this.created.has(ticker)) this.unwatchMarket(ticker);
  }

  leave(sub: EventSubscription): void {
    this.subs.delete(sub);
    if (this.subs.size === 0) this.release();
    else if (!this.closingAll) this.syncRecord(); // not while all end at once: every market would be watched again for nothing
  }

  closeAll(): void {
    this.closingAll = true;
    try {
      for (const sub of [...this.subs]) sub.close();
    } finally {
      this.closingAll = false;
    }
  }

  /** The last subscription ended: every hold, listener and timer goes, and a read in progress stops at its next step. */
  private release(): void {
    if (this.closed) return;
    this.closed = true;
    this.service.forget(this); // first, so the key is free whatever a step below does: the next subscription makes a fresh state
    this.abort.abort();
    clearTimeout(this.readTimer);
    this.readTimer = undefined;
    this.readDueMs = null;
    for (const ticker of [...this.markets.keys()]) this.service.attempt(() => this.unwatchMarket(ticker));
    for (const release of this.releases) this.service.attempt(release);
    this.releases.length = 0;
  }

  /** The owner's probabilities or method, the account's reads or the settings changed: the next tick builds and pushes the view again. */
  ownerChanged(): void {
    this.touch();
  }

  /** Consecutive past-results reads that failed for the series of the read in use: sets the pause before the read that asks again. */
  private pastFailures = 0;

  pastResultsArrived(seriesTicker: string): void {
    if (this.reads?.event.kind !== 'read' || this.reads.event.value.event.seriesTicker !== seriesTicker) return;
    this.touch();
    const past = this.service.pastResults(seriesTicker);
    if (past !== null && pastFailed(past)) {
      // The fair probabilities and the arbitrage flag are withheld until the past results are read: a read after the pause (an applied
      // read asks for them again), not the half-hourly one.
      this.pastFailures += 1;
      this.wantRead(this.service.now() + Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (this.pastFailures - 1)));
    } else {
      this.pastFailures = 0;
    }
  }

  private touch(): void {
    this.version += 1;
  }

  /** Whether any subscription of the event asked for its markets to be recorded. */
  private recordWanted(): boolean {
    for (const sub of this.subs) if (sub.record) return true;
    return false;
  }

  /** A subscription joined or left: the markets are watched again where the record flag changed. */
  private syncRecord(): void {
    const record = this.recordWanted();
    for (const [ticker, hold] of this.markets) {
      if (hold.record === record) continue;
      const old = hold.hubRelease;
      try {
        hold.hubRelease = this.hubWatch(ticker, hold, record); // the new subscription first: the market is never unwatched between
      } catch (err) {
        this.service.log(`event view: a market could not be watched again (${errName(err)})`);
        continue; // the old one stays, with its old flag; the next change tries again
      }
      this.service.attempt(old); // the new one is in place; a throw from the old one's release must not undo or skip anything
    }
  }

  // ---- the feed and the event's news -------------------------------------------------------------------------------------

  private feedState(state: FeedState, initial: boolean): void {
    if (this.closed) return;
    const live = state === 'live';
    if (live === this.feedLive) return;
    this.feedLive = live;
    this.touch();
    if (!live) {
      // The feed went down: trades sent from here on are lost, so the window must not keep counting time as covered. It shows 0 until
      // the feed is back, whose return starts it again below. The count is left alone here: the real feed signals missed trades before it reports the outage, and that has already cleared it.
      this.flowStartMs = null;
      return;
    }
    if (initial) return;
    // Back after it wasn't (a reconnect or a wake): trades sent meanwhile are lost, so the flow starts again; Kalshi replays no
    // `created` sent meanwhile either, so the proof waits for a read made after this, and that read waits out Kalshi's
    // cache so its reply can't predate the return.
    this.restartFlow();
    this.oweReadAfterNow();
  }

  /**
   * A lifecycle message may have been missed: it is as after a reconnect for the reads, since Kalshi replays nothing,
   * but no trade was lost, so the flow is not restarted.
   */
  private lifecycleMissed(): void {
    if (this.closed) return;
    this.oweReadAfterNow();
    this.touch(); // the proof is void until that read
  }

  /** The proof waits for a read made after now, and that read waits out Kalshi's cache so its reply can't predate this. */
  private oweReadAfterNow(): void {
    this.sessionStartMs = this.service.now();
    this.wantRead(this.sessionStartMs + STEPS_READ_DELAY_MS); // the extra millisecond: a timer that fires early would need one more read
  }

  /**
   * The trade stream had a gap, the feed came back, or the first read's markets were just watched: contracts counted so far may be
   * missing others, so the count starts again. While the feed isn't live the window waits for it (see `flowStartMs`).
   */
  private restartFlow(): void {
    if (this.closed) return;
    this.flowStartMs = this.feedLive ? this.service.now() : null;
    for (const hold of this.markets.values()) hold.flow.clear();
    this.touch();
  }

  private eventChange(change: EventChange): void {
    if (this.closed || this.notFound) return; // nothing of a not-found event is watched or read again
    const now = this.service.now();
    if (change.kind === 'market-created') {
      this.created.set(change.ticker, now);
      try {
        this.watchMarket(change.ticker); // at once, so the hub keeps what this very message says of it
      } catch (err) {
        this.service.log(`event view: a created market could not be watched (${errName(err)})`);
      }
      this.wantRead(now);
    } else {
      this.feeUpdates.push({
        eventTicker: this.eventTicker,
        feeTypeOverride: change.feeTypeOverride,
        feeMultiplierOverride: change.feeMultiplierOverride,
        receivedAt: Math.floor(now / 1000),
      });
      this.wantRead(now); // the event's fee changes are read again, and they come only with the whole view's read
    }
    this.touch();
  }

  // ---- reads -------------------------------------------------------------------------------------------------------------

  /** Asks for a read at `atMs`, or as soon after the last read began as the gap allows; an earlier read already planned will do. */
  private wantRead(atMs: number): void {
    if (this.closed || this.notFound) return;
    const due = Math.max(atMs, this.lastStartMs + READ_GAP_MS);
    if (this.readDueMs !== null && this.readDueMs <= due) return;
    clearTimeout(this.readTimer);
    this.readDueMs = due;
    this.readTimer = setTimeout(
      () => {
        this.readTimer = undefined;
        this.readDueMs = null;
        try {
          this.startRead();
        } catch (err) {
          // From a timer: a throw (the injected reads or clock) must not escape, and a retry must be planned.
          this.service.log(`event view: a read could not be started (${errName(err)})`);
          this.readFailed();
        }
      },
      Math.max(0, due - this.service.now()),
    );
    this.readTimer.unref?.();
  }

  private startRead(): void {
    if (this.closed || this.notFound) return;
    const deps = this.service.reads();
    if (deps === undefined) {
      this.wantRead(this.service.now() + NO_CLIENT_RETRY_MS);
      return;
    }
    const seq = ++this.seq;
    this.lastStartMs = this.service.now();
    readEventView(deps, this.eventTicker, Priority.Interactive, this.abort.signal).then(
      (reads) => this.answered(seq, reads),
      () => this.answered(seq, null), // reads.ts types its failures; a throw is a programming error, taken as a failed read
    );
  }

  /**
   * A read has answered. Its event part decides whether it is used: once the hub has been told of it, live values older than it
   * are gone, so its rows must be the ones shown, even when its series or a fee-change list failed (the fee and the proof are then
   * unknown, by the pricing's own rules). Any failed part is tried again after the pause, not left until the half-hourly re-read.
   * Nothing thrown leaves this method: a read that couldn't be applied is a failed read.
   */
  private answered(seq: number, reads: EventViewReads | null): void {
    if (this.closed) return;
    try {
      this.answeredUnsafe(seq, reads);
    } catch (err) {
      this.service.applyFailures += 1;
      this.service.log(`event view: an answer could not be used (${errName(err)})`);
      if (seq === this.seq) this.readFailed();
    }
  }

  private answeredUnsafe(seq: number, reads: EventViewReads | null): void {
    // A read from before a 404 is dropped whole, whenever it answers (see `notFoundSeq`): not applied, not handed to the hub, no plan.
    if (seq <= this.notFoundSeq) return;
    // A request time that isn't a number can't be handed to the hub or used to plan the next read: the read counts as failed.
    let good = reads !== null && reads.event.kind === 'read' && Number.isFinite(reads.event.requestedAtMs);
    if (good && seq > this.appliedSeq) {
      try {
        this.apply(seq, reads as EventViewReads);
      } catch (err) {
        good = false;
        this.service.applyFailures += 1;
        this.service.log(`event view: a read could not be applied (${errName(err)})`);
      }
    }
    if (seq !== this.seq) return; // a read started after this one is still out: its answer plans what follows
    if (reads !== null && reads.event.kind === 'failed' && reads.event.status === 404) {
      this.stopReading(seq);
      return;
    }
    const whole = good && reads !== null && reads.series?.kind === 'read' && reads.seriesFeeChanges?.kind === 'read' && reads.eventFeeChanges?.kind === 'read';
    if (whole) {
      this.failures = 0;
      this.planNext();
    } else {
      this.readFailed();
    }
  }

  /** The latest read failed, wholly or in a part: it is tried again after a growing pause. */
  private readFailed(): void {
    this.failures += 1;
    if (this.reads === null) this.state = 'failed';
    this.touch();
    this.wantRead(this.service.now() + Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (this.failures - 1)));
  }

  /** Kalshi doesn't know the event (404): no retry and no refresh until the subscriptions end. */
  private stopReading(seq: number): void {
    this.notFoundSeq = seq;
    this.notFound = true;
    this.state = 'not-found';
    clearTimeout(this.readTimer);
    this.readTimer = undefined;
    this.readDueMs = null;
    // The event is gone for Kalshi: its rows are withdrawn (the view is built as before any read, like the payoff's) and nothing of it stays
    // watched or counted. Markets a `created` message named go too. The feed and event listeners stay until the subscriptions end.
    this.dropRead();
    this.created.clear();
    for (const ticker of [...this.markets.keys()]) this.unwatchMarket(ticker);
    this.flowStartMs = null;
    this.touch();
  }

  /**
   * Uses a fresh read: hands it to the hub first, then watches every market it lists, and only then takes its rows, so a read that
   * throws half way changes nothing the view shows (the caller counts it as failed). The hub is not undone, though: a throw after
   * `noteEventRead` leaves the hub having dropped live strike values older than this read while the view still shows the earlier rows,
   * until the retry's read applies. The note stays first, so the markets are not watched before the hub knows of the read.
   */
  private apply(seq: number, reads: EventViewReads): void {
    const event = reads.event;
    if (event.kind !== 'read') return;
    // Before any `marketInfo` (the view takes them after this), so a live value the read supersedes isn't merged back (adapters.ts).
    noteEventRead(this.service.hub, event);
    const listed = new Set(event.value.markets.map((m) => m.ticker));
    for (const ticker of listed) this.watchMarket(ticker);
    for (const ticker of [...this.markets.keys()]) if (!listed.has(ticker) && !this.created.has(ticker)) this.unwatchMarket(ticker);
    // The first read in use (the event's first, or the first after a join dropped the old one): its markets were only now watched, so
    // no trade before this is counted, and the window counts from here, not from the open or the join.
    if (this.reads === null) this.restartFlow();
    // Taken before the state below is replaced (the watches and unwatches above have run), so a hub that throws here leaves the applied read, the marks and the held reads as they were. A mark the read did not clear (set
    // less than 5 s before its request) stays "unknown", so a later change of the mark is judged against the truth.
    const marked = new Map<string, boolean>();
    for (const ticker of this.markets.keys()) marked.set(ticker, this.service.hub.marketInfo(ticker)?.unreadable.includes('price_ranges') ?? false);
    this.appliedSeq = seq;
    this.reads = reads;
    this.readRequestedAtMs = event.requestedAtMs;
    this.state = 'ready';
    for (const [ticker, hold] of this.markets) {
      const still = marked.get(ticker) ?? false;
      if (still && !hold.stepsUnknown) hold.stepsMarkedAtMs = this.service.now(); // marked before this watch saw it: its stamp is not known, so it counts from now (the hub's is no later)
      hold.stepsUnknown = still;
    }
    for (const ticker of [...this.created.keys()]) if (listed.has(ticker)) this.created.delete(ticker);
    // The fee code ignores an update received at or before the row's read less the margin; nothing older is needed again.
    this.feeUpdates = this.feeUpdates.filter((u) => u.receivedAt > event.readAt - CHANGE_MARGIN);
    // With every applied read: it returns at once while the results are held or being read, so only a failed or
    // missing one is asked for again.
    this.service.wantPastResults(event.value.event.seriesTicker);
    this.touch();
  }

  /** After a read that was whole: whatever it still leaves owed, then the half-hourly re-read. */
  private planNext(): void {
    const now = this.service.now();
    if (this.feedLive && this.sessionOwed()) this.wantRead(this.sessionStartMs + STEPS_READ_DELAY_MS);
    if (this.createdOwed()) this.wantRead(now);
    const watched = this.watchOwedAtMs();
    if (watched !== null) this.wantRead(watched);
    const stepsAt = this.stepsOwedAtMs();
    if (stepsAt !== null) this.wantRead(stepsAt);
    this.wantRead(this.readRequestedAtMs + REFRESH_MS);
  }

  /** The read in use was requested too early to speak for the session the feed came back in (its reply may be 5 s older). */
  private sessionOwed(): boolean {
    return this.readRequestedAtMs - FRESH_READ_CACHE_MS < this.sessionStartMs;
  }

  /**
   * A created market no read lists, which arrived too late for the read in use to have seen it (its reply may describe the event
   * as it was 5 s before the request): a later read may list it. One that arrived earlier and is still missing stays missing, and
   * the proof void, until a read lists it; the half-hourly re-read keeps looking.
   */
  private createdOwed(): boolean {
    for (const at of this.created.values()) if (at > this.readRequestedAtMs - FRESH_READ_CACHE_MS) return true;
    return false;
  }

  /**
   * When the next read is owed for markets watched for the first time: the read in use may be up to 5 s older than its
   * request, and was made before the watch began, so a lifecycle message in between was dropped. A read requested at least 5 s
   * after the watch began has seen everything since. Null when every watch is covered by the read in use.
   */
  private watchOwedAtMs(): number | null {
    let at: number | null = null;
    for (const hold of this.markets.values()) {
      const due = hold.watchedAtMs + FRESH_READ_CACHE_MS;
      if (this.readRequestedAtMs < due) at = at === null ? due : Math.max(at, due);
    }
    return at;
  }

  /**
   * When the next read is owed for price steps still marked unreadable after the read in use: a mark first seen less
   * than 5 s before that read's request may not be cleared by it (the hub keeps such a mark). A read requested 5 s after the mark was
   * seen is owed once; a mark that outlives that read is the field being unreadable, not new, and asks for nothing more.
   */
  private stepsOwedAtMs(): number | null {
    let at: number | null = null;
    for (const hold of this.markets.values()) {
      if (!hold.stepsUnknown) continue;
      const due = hold.stepsMarkedAtMs + STEPS_READ_DELAY_MS;
      if (this.readRequestedAtMs < due) at = at === null ? due : Math.max(at, due);
    }
    return at;
  }

  /** The proof's session input: the feed is down, or no read since it came back speaks for the new session. */
  private sessionChanged(): boolean {
    return !this.feedLive || this.sessionOwed();
  }

  // ---- markets -----------------------------------------------------------------------------------------------------------

  /**
   * One hub subscription for the market, with the record flag given; the pushes of an older one for the same hold are ignored.
   * Throws when the hub does, leaving the hold as it was.
   */
  private hubWatch(ticker: string, hold: MarketHold, record: boolean): () => void {
    const previous = hold.gen;
    const gen = previous + 1;
    hold.gen = gen;
    try {
      const release = this.service.hub.subscribe(this.service.hubId(), { ticker, periodMinutes: 1, book: true, bars: false, record }, (m) => {
        if (m.type !== 'live' || this.markets.get(ticker) !== hold || hold.gen !== gen) return;
        hold.held = applyLive(hold.held, m);
        this.touch();
      });
      hold.record = record;
      return release;
    } catch (err) {
      hold.gen = previous;
      throw err;
    }
  }

  private watchMarket(ticker: string): void {
    if (this.markets.has(ticker)) return;
    const hub = this.service.hub;
    const hold: MarketHold = { held: NO_LIVE, flow: new FlowWindow(), gen: 0, record: false, watchedAtMs: this.service.now(), stepsUnknown: false, stepsMarkedAtMs: -Infinity, hubRelease: () => undefined, releases: [] };
    this.markets.set(ticker, hold);
    const mine = () => this.markets.get(ticker) === hold;
    try {
      hold.hubRelease = this.hubWatch(ticker, hold, this.recordWanted());
      hold.releases.push(
        hub.onTrade(ticker, (trade) => {
          if (!mine()) return;
          hold.flow.add(trade, this.service.now());
          this.touch();
        }),
      );
      hold.releases.push(
        hub.onMarketChange(ticker, (info) => {
          if (!mine()) return;
          // Steps that became unknown ask for a fresh read, once per change of the mark, not at every message. The read
          // is asked for 5 s and a millisecond on: the hub clears only a mark set before the read's request less Kalshi's
          // cache, so a read asked for now could never clear it, nor one asked at exactly the cutoff (`STEPS_READ_DELAY_MS`).
          const unknown = info.unreadable.includes('price_ranges');
          // The hub re-stamps the mark with every message that carries the steps unreadable, so the time follows it; a
          // read asked within 5 s of the last stamp could not clear it, and the next applied read plans another (`stepsOwedAtMs`). Only
          // the change asks for a read now, so a stream of such messages asks for no more than one per 5 s.
          if (unknown && !hold.stepsUnknown) {
            hold.stepsMarkedAtMs = this.service.now();
            this.wantRead(hold.stepsMarkedAtMs + STEPS_READ_DELAY_MS);
          } else if (unknown) hold.stepsMarkedAtMs = this.service.now();
          hold.stepsUnknown = unknown;
          this.touch();
        }),
      );
    } catch (err) {
      this.unwatchMarket(ticker); // a half-made hold is released, whatever was registered before the throw
      throw err;
    }
  }

  private unwatchMarket(ticker: string): void {
    const hold = this.markets.get(ticker);
    if (!hold) return;
    this.markets.delete(ticker);
    // Each step on its own: a hub subscription that won't release must not leave the market's listeners behind.
    this.service.attempt(hold.hubRelease);
    for (const release of hold.releases) this.service.attempt(release);
  }

  // ---- the view ----------------------------------------------------------------------------------------------------------

  /** Whether Kalshi said the event isn't found (the payoff subscriptions answer that without building the inputs). */
  isNotFound(): boolean {
    return this.state === 'not-found';
  }

  /** The parts built at the latest time asked, so subscriptions ticking together share one build. */
  private partsCache: { version: number; nowMs: number; parts: { view: EventLiveView; payoff: PayoffContext | null } } | null = null;

  buildParts(nowMs: number): { view: EventLiveView; payoff: PayoffContext | null } {
    const c = this.partsCache;
    if (c !== null && c.version === this.version && c.nowMs === nowMs) return c.parts;
    const parts = this.computeParts(nowMs);
    this.partsCache = { version: this.version, nowMs, parts };
    return parts;
  }

  /** A payoff view of the legs, from the build's context and the settings as they are now. */
  payoffViewOf(context: PayoffContext | null, legs: readonly PayoffLeg[], presets: readonly PayoffPresetSpec[]): PayoffView {
    const { valueSettings, settingsRead } = this.service.valueInputsOf(this.eventTicker);
    return buildPayoffView({
      eventTicker: this.eventTicker,
      eventState: this.state,
      context,
      legs,
      presets,
      interestRate: valueSettings.interestRate,
      settingsRead,
    });
  }

  private computeParts(nowMs: number): { view: EventLiveView; payoff: PayoffContext | null } {
    const hub = this.service.hub;
    const infos = new Map<string, LiveMarketInfo>();
    const event = this.reads?.event.kind === 'read' ? this.reads.event.value : null;
    // Taken now, after the read in use was handed to the hub (`apply`).
    if (event) {
      for (const m of event.markets) {
        const info = hub.marketInfo(m.ticker);
        if (info !== undefined) infos.set(m.ticker, info);
      }
    }
    const held = new Map<string, HeldLive>();
    const flows = new Map<string, number>();
    for (const [ticker, hold] of this.markets) {
      held.set(ticker, hold.held);
      flows.set(ticker, hold.flow.net(nowMs));
    }
    const owner = this.service.ownerOf(this.eventTicker);
    return buildEventParts({
      ...this.service.valueInputsOf(this.eventTicker),
      eventTicker: this.eventTicker,
      state: this.state,
      method: owner.method,
      owner,
      reads: this.reads,
      held,
      infos,
      flows,
      flowWindowSec: this.reads === null || this.flowStartMs === null ? 0 : flowWindowSec(this.flowStartMs, nowMs),
      feeUpdates: this.feeUpdates,
      resolutions: this.service.resolutions(),
      pastResults: event ? this.service.pastResults(event.event.seriesTicker) : null,
      createdTickers: [...this.created.keys()],
      sessionChanged: this.sessionChanged(),
      now: Math.floor(nowMs / 1000),
      onError: (what, err) => {
        this.service.viewFailures += 1;
        this.service.log(`event view: the ${what} could not be computed (${errName(err)})`);
      },
    });
  }
}
