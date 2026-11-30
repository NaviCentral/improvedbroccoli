/**
 * The fake core's event side (KaDesk's decision 62): the event grid's live subscriptions, and the requests the window's event panel
 * makes beside them (the value refresh, the owner's probabilities, the followed series). Not money path,
 * never shipped, synthetic data only. Each answer follows the real data channel's (packages/core/src/data-channel.ts):
 * `event-subscribe` is `DataChannel.handle`, the rest are `runValueRefresh`, `runProbabilities`, and `runFollowed`.
 *
 * A test sets the views the grid shows (`set`, `clear`); the fake never computes one. A subscription starts with a `reading` view pushed
 * at once, as the real core's does (`EventSubscription.start()` flushes the state as it is, before its first read answers); where the
 * test has set a view for the event, that view is pushed at once instead.
 */
import { emptyEventView } from './event-view';
import type { AccountReadState, CoreToUi, EventLiveView, FairMethod, FollowedSeries, OwnerProbability, UiToCore } from '@improvedbroccoli/protocol';

/** The real channel's words for a core with no event service (data-channel.ts, `event-subscribe`). */
export const EVENTS_UNAVAILABLE = 'live data is not available';
/** The real channel's words when the page's live subscriptions are at the limit (data-channel.ts `MAX_LIVE_SUBSCRIPTIONS`, 100, shared by the live, event and payoff subscriptions). */
export const TOO_MANY_LIVE = 'too many live subscriptions';
export const MAX_LIVE_SUBSCRIPTIONS = 100;
/** track/followed-series-store.ts `MAX_FOLLOWED_SERIES`. */
export const MAX_FOLLOWED_SERIES = 200;

/** What the owner's probabilities file says it is (value/owner-probabilities.ts `notReadyMessage`). */
export type OwnerFileState = 'loading' | 'ready' | 'failed';

export interface FakeEventsOptions {
  push(message: CoreToUi): void;
  /** An id another kind of subscription of the fake core holds: an event subscribe with it is dropped (data-channel.ts `inUse`). */
  idInUse(id: number): boolean;
  /** How many live subscriptions of the fake core's other kinds are running (they share the 100 limit with the event ones). */
  otherLiveCount(): number;
  /** The words an event subscribe is refused with, or null: `FakeCore.refuseEvents`. */
  refusal(): string | null;
  /** Unix seconds, for a followed series' `followedAt`. */
  nowSec(): number;
}

export class FakeEvents {
  /** What a `value-refresh` answers: how each read ended (the real core's `AccountReadState` words). Default 'read' for both. */
  valueRefresh: { portfolio: AccountReadState; positions: AccountReadState } = { portfolio: 'read', positions: 'read' };
  /** The state of the owner's probabilities file: until it is 'ready', `probabilities-set` and `probabilities-method` are refused as the real core refuses them. */
  ownerState: OwnerFileState = 'ready';
  /** Every `probabilities-set` the fake saved, in order (the values as the page sent them). */
  readonly probabilitySets: Array<{ eventTicker: string; values: OwnerProbability[] }> = [];
  /** Every `probabilities-method` the fake saved, in order. */
  readonly probabilityMethods: Array<{ eventTicker: string; method: FairMethod }> = [];
  /** The followed series, oldest first (a test may fill it before the page asks). */
  followed: FollowedSeries[] = [];

  private readonly o: FakeEventsOptions;
  private readonly views = new Map<string, EventLiveView>();
  private readonly subs = new Map<number, string>();
  private stopped = false;

  constructor(o: FakeEventsOptions) {
    this.o = o;
  }

  /** Sets (or replaces) the event's view and pushes it at once to every subscription of the event. */
  set(eventTicker: string, view: EventLiveView): void {
    this.views.set(eventTicker, view);
    for (const [id, ticker] of this.subs) if (ticker === eventTicker) this.o.push({ type: 'event-live', id, view });
  }

  /** Forgets the event's view: nothing is pushed now (the page keeps what it last had, as with a real core that stops saying), and a later subscription gets the `reading` view. A later `set` pushes again. */
  clear(eventTicker: string): void {
    this.views.delete(eventTicker);
  }

  /** The view the test last set for the event, or undefined. */
  view(eventTicker: string): EventLiveView | undefined {
    return this.views.get(eventTicker);
  }

  /** The ids of the running event subscriptions, with their events. */
  subscriptions(): Array<{ id: number; eventTicker: string }> {
    return [...this.subs].map(([id, eventTicker]) => ({ id, eventTicker }));
  }

  /** True when `id` is a running event subscription (the id is in use for the other kinds). */
  has(id: number): boolean {
    return this.subs.has(id);
  }

  /** Every event subscription forgotten (a new port); the views and the lists are kept, as the core's are across a reload. */
  dropSubscriptions(): void {
    this.subs.clear();
  }

  stop(): void {
    this.stopped = true;
    this.subs.clear();
  }

  /** `event-subscribe`: data-channel.ts. The id in use is dropped; refused as the real core refuses; else the view (or the empty `reading` one) is pushed at once. */
  subscribe(id: number, eventTicker: string): void {
    if (this.stopped || this.subs.has(id) || this.o.idInUse(id)) return;
    const refused = this.o.refusal();
    if (refused !== null) {
      this.o.push({ type: 'error', id, message: refused });
      return;
    }
    if (this.o.otherLiveCount() + this.subs.size >= MAX_LIVE_SUBSCRIPTIONS) {
      this.o.push({ type: 'error', id, message: TOO_MANY_LIVE });
      return;
    }
    this.subs.set(id, eventTicker);
    this.o.push({ type: 'event-live', id, view: this.views.get(eventTicker) ?? emptyEventView(eventTicker, 'reading') });
  }

  /** How many event subscriptions are running (they count with the live ones toward the 100 limit). */
  get size(): number {
    return this.subs.size;
  }

  /** `event-unsubscribe`: an id that isn't a running event subscription is ignored (data-channel.ts `endSubscription`). */
  unsubscribe(id: number): void {
    this.subs.delete(id);
  }

  /** The requests this side answers. True when it handled `m` (the answer, if any, was pushed). */
  handle(m: UiToCore): boolean {
    if (this.stopped) return false;
    switch (m.type) {
      case 'value-refresh': // runValueRefresh
        this.o.push({ type: 'value-refreshed', id: m.id, portfolio: this.valueRefresh.portfolio, positions: this.valueRefresh.positions });
        return true;
      case 'probabilities-set': // runProbabilities
        if (this.notReady(m.id)) return true;
        this.probabilitySets.push({ eventTicker: m.eventTicker, values: m.values.map((v) => ({ ...v })) });
        this.o.push({ type: 'probabilities-saved', id: m.id });
        return true;
      case 'probabilities-method':
        if (this.notReady(m.id)) return true;
        this.probabilityMethods.push({ eventTicker: m.eventTicker, method: m.method });
        this.o.push({ type: 'probabilities-saved', id: m.id });
        return true;
      case 'followed-load':
        this.pushFollowed(m.id);
        return true;
      case 'followed-set': // FollowedSeriesStore.set
        this.setFollowed(m.id, m.seriesTicker, m.follow);
        return true;
      default:
        return false;
    }
  }

  private fail(id: number, message: string): void {
    this.o.push({ type: 'error', id, message });
  }

  private notReady(id: number): boolean {
    if (this.ownerState === 'ready') return false;
    this.fail(id, this.ownerState === 'failed' ? 'your probabilities could not be read, so nothing can be saved yet' : 'your probabilities are still being read; try again in a moment');
    return true;
  }

  private pushFollowed(id: number): void {
    this.o.push({ type: 'followed', id, series: this.followed.map((s) => ({ ...s })), limit: MAX_FOLLOWED_SERIES });
  }

  private setFollowed(id: number, seriesTicker: string, follow: boolean): void {
    const at = this.followed.findIndex((s) => s.seriesTicker === seriesTicker);
    if (follow) {
      if (at < 0) {
        if (this.followed.length >= MAX_FOLLOWED_SERIES) {
          this.fail(id, `at most ${MAX_FOLLOWED_SERIES} series can be followed`);
          return;
        }
        this.followed = [...this.followed, { seriesTicker, followedAt: this.o.nowSec() }];
      }
    } else if (at >= 0) {
      this.followed = this.followed.filter((s) => s.seriesTicker !== seriesTicker);
    }
    this.pushFollowed(id);
  }
}
