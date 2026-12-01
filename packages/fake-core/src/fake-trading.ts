// The fake core's trading half (KaDesk's decision 62): the ticket and the account panel's messages, answered as the real core answers them, over a scenario
// a test sets up (positions, orders placed elsewhere, fills). Not shipped; synthetic data only. The reply shapes are the real core's
// (packages/core/src/ticket/ticket-service.ts, account/account-view.ts, data-channel.ts); the figures are simple stand-ins.
import { ACCOUNT_ELSEWHERE_MAX, ACCOUNT_ENDED_MAX, ACCOUNT_ORDERS_MAX, ACCOUNT_POSITIONS_MAX, TICKET_ELSEWHERE_MAX } from '@improvedbroccoli/protocol';
import type {
  AccountEndedOrder,
  AccountOrder,
  AccountOtherOrder,
  AccountPosition,
  AccountView,
  CoreToUi,
  FeedState,
  FundingStatus,
  TicketAmendResult,
  TicketCancelResult,
  TicketIntent,
  TicketOrder,
  TicketOtherOrder,
  TicketPlaceResult,
  TicketPreview,
  TicketState,
  TicketTakeResult,
  UiToCore,
} from '@improvedbroccoli/protocol';
import { costOf, placeRefusal, previewOf, slippageOf } from './fake-checks';
import type { CheckContext, FakeMarketState } from './fake-checks';

export interface FakeTradingOptions {
  /** A reply or push to the page. */
  push(message: CoreToUi): void;
  /** Unix ms. */
  now(): number;
  /** The market as the fake core holds it now, for the checks; null: unknown. */
  market(ticker: string): FakeMarketState | null;
  /** The live feed's state now, for the checks. */
  feed(): FeedState;
  /** An id the fake core's own subscriptions use: a subscribe with it is dropped, as the data channel's `inUse`. */
  idInUse(id: number): boolean;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /**
   * How long after a change (and after a ticket subscription's first state) the follow-up pushes wait, ms, as the real core's refresh
   * (`FAKE_REFRESH_MS`). 0 (the default): everything is pushed at once. The reply to a place or a cancel is always sent at once.
   */
  refreshMs?: number;
}

/** The real core reads again and pushes this long after a place or a cancel (`TICKET_REFRESH_MS`, `ACCOUNT_REFRESH_MS`). */
export const FAKE_REFRESH_MS = 300;
/** The account view is pushed again this often while subscribed, as the real core's poll (`ACCOUNT_POLL_MS`). */
export const FAKE_ACCOUNT_POLL_MS = 10_000;
/** A funding status with every funded shard at or above its floor (synthetic figures, micro-dollars), for scripts to set. */
export const FAKE_FUNDING_KEPT: FundingStatus = {
  state: 'kept',
  stopReason: null,
  inFlight: 0,
  stuck: false,
  orderWaiting: false,
  shards: [
    { exchangeIndex: 0, availableMicro: 120_500_000, floorMicro: 10_000_000 },
    { exchangeIndex: 2, availableMicro: 15_250_000, floorMicro: 10_000_000 },
    { exchangeIndex: 3, availableMicro: 10_000_000, floorMicro: 10_000_000 },
  ],
  movedTodayMicro: 25_000_000,
  dayMaxMicro: 100_000_000,
  notice: null,
};
/**
 * The day the fake account view carries until a script sets another: nothing committed today, against the real core's daily cap (the gateway's
 * `DAILY_CAP`, $10; the cross-check in packages/core/src/contract/cross-account.test.ts holds the two caps equal).
 */
export const FAKE_DAY: { costMicro: number; capMicro: number } = { costMicro: 0, capMicro: 10_000_000 };
/**
 * The funding status the fake account view carries until a script sets another: what the real core shows with no money key (funding off,
 * nothing read), so the real-against-fake cross-checks see the same shape.
 */
export const FAKE_FUNDING_OFF: FundingStatus = {
  state: 'off',
  stopReason: null,
  inFlight: 0,
  stuck: false,
  orderWaiting: false,
  shards: [
    { exchangeIndex: 0, availableMicro: null, floorMicro: 0 },
    { exchangeIndex: 2, availableMicro: null, floorMicro: 10_000_000 },
    { exchangeIndex: 3, availableMicro: null, floorMicro: 10_000_000 },
  ],
  movedTodayMicro: 0,
  dayMaxMicro: 100_000_000,
  notice: null,
};
/** The ticket state is pushed again this often per ticket subscription, as the real core's poll (`TICKET_POLL_MS`). */
export const FAKE_TICKET_POLL_MS = 5_000;

/** The most subscriptions of each kind one page may hold (data-channel.ts). */
const MAX_TICKET_SUBSCRIPTIONS = 12;
const MAX_ACCOUNT_SUBSCRIPTIONS = 4;
const ONE_DOLLAR = 10_000;
/** The ledger's word for a placed order (`accepted`); a test may set another with `setOrderState`. */
const PLACED_STATE = 'accepted';

interface OpenOrder {
  orderKey: string;
  ticker: string;
  bookSide: 'bid' | 'ask';
  yesPrice: number;
  count: number;
  /** The order's maximum cost, $0.000001 units. */
  cost: number;
  /** The fee stand-in at placing, $0.000001 units: the day's cost counts it with the cost (gateway.ts adds maxFee per order). */
  fee: number;
  /** The ledger's state word. */
  state: string;
}

/** A timer that is armed at most once at a time. */
class Poll {
  private handle: unknown;
  private armed = false;
  constructor(
    private readonly o: FakeTradingOptions,
    private readonly ms: number,
    private readonly tick: () => void,
    /** False once the fake core has stopped for good: nothing is armed again. */
    private readonly live: () => boolean = () => true,
  ) {}
  arm(): void {
    if (this.armed || !this.live()) return;
    this.armed = true;
    this.handle = this.o.setTimer(() => {
      this.armed = false;
      this.handle = undefined;
      this.tick();
    }, this.ms);
  }
  clear(): void {
    if (this.handle !== undefined) this.o.clearTimer(this.handle);
    this.handle = undefined;
    this.armed = false;
  }
}

interface PositionRow {
  position: number;
  marketExposure: number | null;
}

type Ended = AccountEndedOrder & { bookSide: 'bid' | 'ask'; orderKey: string };

export class FakeTrading {
  /** The trading account; null: no account, every list in the account view is null. */
  account: number | null = 0;
  /** When set, the next ticket-place answers this (nothing is added unless it is 'placed'), then null again. */
  nextPlace: TicketPlaceResult | null = null;
  /** When true, the next ticket-place is held, unanswered, until `releasePlace()` (the flag is cleared when it is taken). The answer is worked out at the release, so `nextPlace` may be set before or after. */
  holdNextPlace = false;
  /**
   * When set, the next ticket-take answers this, then null again; otherwise a take is judged by the place's checks and fills in full at its slippage limit
   * (it changes no order or position), the answer carrying that limit as the real core's does (`limit`, the order side's own terms).
   */
  nextTake: TicketTakeResult | null = null;
  /** Likewise for the next ticket-cancel (the order stays unless it is 'canceled'). */
  nextCancel: TicketCancelResult | null = null;
  /** When set, every preview answers it. */
  previewOverride: TicketPreview | null = null;
  /** Those lists are null in the account view (and the ticket state's position is null when `positions` is set). */
  unreadable: { orders?: boolean; elsewhere?: boolean; positions?: boolean; ended?: boolean } = {};
  /** When set, that kind of subscribe is answered `error` with these words, and nothing is subscribed. */
  refuse: { ticket?: string; account?: string } = {};
  /** The funding status the account view carries (null: the core has no funding object); a script sets it with `setFunding`. */
  funding: FundingStatus | null = FAKE_FUNDING_OFF;
  /** The day's committed cost and cap the account view carries (null: unreadable); a script sets it with `setDay`. */
  day: { costMicro: number; capMicro: number } | null = { ...FAKE_DAY };
  /** Kalshi's cash and portfolio value the account view carries (null, as the real core's before a balance read); a script sets it with `setBalance`. */
  balance: { cashMicro: number; portfolioMicro: number } | null = null;
  /** The fee stand-in for the checks, $0.000001 per order. */
  fee = 0;
  /**
   * A press of the kill switch under way (decisions 41 and 43: the core's stopping state, from main's `kill` to its `kill-over`; the fake desk's press
   * sets it with `setStopping`): every new order, take and move is refused `stopping`, and the account view's funding shows moves stopped (`stopping`).
   */
  stopping = false;

  private readonly o: FakeTradingOptions;
  private readonly open: OpenOrder[] = [];
  private readonly positions = new Map<string, PositionRow>();
  private readonly elsewhereOrders: AccountOtherOrder[] = [];
  /** Newest first. */
  private readonly endedOrders: Ended[] = [];
  private readonly tickets = new Map<number, string>();
  private readonly accounts = new Set<number>();
  /** The cost and fee of the orders that have filled: they stay in the day's cost (a cancel gives back only the unfilled). */
  private filledCost = 0;
  private counter = 0;
  /** Set by `stop()`: nothing is subscribed, pushed or armed after it. */
  private stopped = false;
  private heldPlace: (() => void) | null = null;
  private readonly accountPoll: Poll;
  /** One poll per ticket subscription, by id, as the real service arms its own 5 s timer for each. */
  private readonly ticketPolls = new Map<number, Poll>();
  /** The position each ticket subscription was last told (null: not read yet, or unreadable). */
  private readonly lastPositions = new Map<number, number | null>();
  private readonly refreshMs: number;
  /** The one timer a change arms (several changes within the wait push once), and the markets changed since it was armed. */
  private readonly refresh: Poll;
  private readonly changedTickers = new Set<string>();
  /** A ticket subscription's second state (with the position), pending, by subscription id. */
  private readonly followUps = new Map<number, unknown>();

  constructor(o: FakeTradingOptions) {
    this.o = o;
    this.refreshMs = o.refreshMs ?? 0;
    const live = (): boolean => !this.stopped;
    this.refresh = new Poll(
      o,
      this.refreshMs,
      () => {
        const tickers = new Set(this.changedTickers);
        this.changedTickers.clear();
        for (const [id, ticker] of [...this.tickets]) {
          if (tickers.has(ticker)) this.pushTicket(id, ticker);
        }
        this.pushAccount();
      },
      live,
    );
    this.accountPoll = new Poll(
      o,
      FAKE_ACCOUNT_POLL_MS,
      () => {
        if (this.accounts.size === 0) return;
        this.accountPoll.arm();
        this.pushAccount();
      },
      live,
    );
  }

  /** A ticket or account subscription uses this id. */
  has(id: number): boolean {
    return this.tickets.has(id) || this.accounts.has(id);
  }

  /** The day's cost so far: the open and the filled orders' costs plus their fees, $0.000001 units. */
  get spent(): number {
    return this.open.reduce((sum, c) => sum + c.cost + c.fee, 0) + this.filledCost;
  }

  /** Sets the ledger's state word on an open order (the window shows it as is). */
  setOrderState(orderKey: string, state: string): boolean {
    const c = this.open.find((x) => x.orderKey === orderKey);
    if (c === undefined) return false;
    c.state = state;
    this.changed([c.ticker]);
    return true;
  }

  /** improvedbroccoli's open orders, oldest first. */
  get openOrders(): ReadonlyArray<{ orderKey: string; ticker: string }> {
    return this.open.map((c) => ({ orderKey: c.orderKey, ticker: c.ticker }));
  }

  /** The ticket's and the account panel's messages: answered, true. Anything else: false, nothing sent. */
  handle(m: UiToCore): boolean {
    switch (m.type) {
      case 'ticket-subscribe':
        this.ticketSubscribe(m.id, m.ticker);
        return true;
      case 'ticket-unsubscribe':
        this.tickets.delete(m.id);
        this.clearTicketTimers(m.id);
        return true;
      case 'ticket-preview':
        this.o.push({ type: 'ticket-preview-result', id: m.id, preview: this.preview(m.intent, m.take === true) });
        return true;
      case 'ticket-place':
        this.place(m.id, m.intent, m.postOnly);
        return true;
      case 'ticket-take': {
        const scripted = this.nextTake;
        this.nextTake = null;
        this.o.push({ type: 'ticket-take-result', id: m.id, result: scripted ?? this.takeAnswer(m.intent) });
        return true;
      }
      case 'ticket-cancel':
        this.cancel(m.id, m.orderKey);
        return true;
      case 'ticket-amend':
        this.amend(m.id, m.orderKey, m.price, m.count); // the YES price (fluffyfiesta's decision 30)
        return true;
      case 'ticket-close':
        this.o.push({ type: 'ticket-close-result', id: m.id, result: { kind: 'refused', reason: 'not-in-fake-core' } });
        return true;
      case 'ticket-put-back':
        this.o.push({ type: 'ticket-put-back-result', id: m.id, result: { kind: 'none' } });
        return true;
      case 'account-subscribe':
        this.accountSubscribe(m.id);
        return true;
      case 'account-unsubscribe':
        if (this.accounts.delete(m.id) && this.accounts.size === 0) this.accountPoll.clear();
        return true;
      default:
        return false;
    }
  }

  /** A new port: every ticket and account subscription is forgotten, nothing is sent. */
  dropSubscriptions(): void {
    this.tickets.clear();
    this.accounts.clear();
    this.clearTimers();
  }

  /** Timers cleared, for good: a later subscribe, scenario call or timer arms and pushes nothing. */
  stop(): void {
    this.stopped = true;
    this.clearTimers();
  }

  private clearTimers(): void {
    this.accountPoll.clear();
    for (const poll of this.ticketPolls.values()) poll.clear();
    this.ticketPolls.clear();
    this.lastPositions.clear();
    this.refresh.clear();
    this.changedTickers.clear();
    for (const handle of this.followUps.values()) this.o.clearTimer(handle);
    this.followUps.clear();
  }

  /** A ticket subscription's poll, pending follow-up and last position are forgotten. */
  private clearTicketTimers(id: number): void {
    this.ticketPolls.get(id)?.clear();
    this.ticketPolls.delete(id);
    this.lastPositions.delete(id);
    const handle = this.followUps.get(id);
    if (handle === undefined) return;
    this.o.clearTimer(handle);
    this.followUps.delete(id);
  }

  // ---- the scenario -----------------------------------------------------------------------------------------------

  /** Sets the market's position (signed, 0.01-contract units); 0 removes it. */
  setPosition(ticker: string, position: number, marketExposure: number | null = null): void {
    if (position === 0) this.positions.delete(ticker);
    else this.positions.set(ticker, { position, marketExposure });
    this.changed([ticker]);
  }

  /** Sets the stopping state (a press of the kill switch under way, or ended) and pushes the account view now, its funding line changed. */
  setStopping(on: boolean): void {
    if (this.stopping === on) return;
    this.stopping = on;
    this.pushAccount();
  }

  /**
   * The kill switch's sweep (the core's, at a press): every one of improvedbroccoli's open orders is cancelled, ended `canceled-by-improvedbroccoli` (its
   * unfilled cost and fee given back to the day), and the change pushed. Orders placed elsewhere stay. Returns how many it cancelled.
   */
  sweep(): number {
    const keys = this.open.map((c) => c.orderKey);
    const tickers = new Set<string>();
    for (const key of keys) {
      const c = this.take(key, 'canceled-by-improvedbroccoli');
      if (c !== undefined) tickers.add(c.ticker);
    }
    if (tickers.size > 0) this.changed([...tickers]);
    return keys.length;
  }

  /** Sets the funding status the account view carries (null: none) and pushes the view now. */
  setFunding(status: FundingStatus | null): void {
    this.funding = status === null ? null : { ...status, shards: status.shards.map((x) => ({ ...x })) };
    this.pushAccount();
  }

  /** Sets the day's figure the account view carries (null: unreadable) and pushes the view now. */
  setDay(day: { costMicro: number; capMicro: number } | null): void {
    this.day = day === null ? null : { ...day };
    this.pushAccount();
  }

  /** Sets the balance the account view carries (null: none read) and pushes the view now; its read time is the view's. */
  setBalance(balance: { cashMicro: number; portfolioMicro: number } | null): void {
    this.balance = balance === null ? null : { ...balance };
    this.pushAccount();
  }

  /** An order placed on Kalshi's site. */
  addElsewhere(order: AccountOtherOrder): void {
    this.elsewhereOrders.push({ ...order });
    this.changed([order.ticker]);
  }

  /** Removes the oldest order placed elsewhere at that ticker and price. */
  removeElsewhere(ticker: string, price: number): boolean {
    const i = this.elsewhereOrders.findIndex((e) => e.ticker === ticker && e.price === price);
    if (i < 0) return false;
    this.elsewhereOrders.splice(i, 1);
    this.changed([ticker]);
    return true;
  }

  /** improvedbroccoli's open order executes: ended 'filled'; the position moves by its count in YES terms. */
  fill(orderKey: string): boolean {
    const c = this.take(orderKey, 'filled');
    if (c === undefined) return false;
    this.filledCost += c.cost + c.fee;
    const was = this.positions.get(c.ticker);
    const next = (was?.position ?? 0) + (c.bookSide === 'bid' ? c.count : -c.count);
    if (next === 0) this.positions.delete(c.ticker);
    else this.positions.set(c.ticker, { position: next, marketExposure: was?.marketExposure ?? null });
    this.changed([c.ticker]);
    return true;
  }

  /** The order ended by Kalshi or its site: ended 'canceled'. */
  endOutside(orderKey: string): boolean {
    const c = this.take(orderKey, 'canceled');
    if (c === undefined) return false;
    this.changed([c.ticker]);
    return true;
  }

  /** The account view, pushed now to every account subscription. */
  pushAccount(): void {
    if (this.stopped) return;
    for (const id of [...this.accounts]) this.o.push({ type: 'account-state', id, state: this.accountView() });
  }

  // ---- the ticket -------------------------------------------------------------------------------------------------

  private ticketSubscribe(id: number, ticker: string): void {
    if (this.stopped || this.has(id) || this.o.idInUse(id)) return; // an id in use: dropped, as the data channel does
    if (this.refuse.ticket !== undefined) {
      this.o.push({ type: 'error', id, message: this.refuse.ticket });
      return;
    }
    if (this.tickets.size >= MAX_TICKET_SUBSCRIPTIONS) {
      this.o.push({ type: 'error', id, message: 'too many ticket subscriptions' });
      return;
    }
    this.tickets.set(id, ticker);
    this.lastPositions.set(id, null);
    // As the real service, one 5 s timer per subscription, armed at its own subscribe.
    const poll = new Poll(
      this.o,
      FAKE_TICKET_POLL_MS,
      () => {
        if (this.tickets.get(id) !== ticker) return;
        poll.arm();
        this.pushTicket(id, ticker);
      },
      () => !this.stopped,
    );
    this.ticketPolls.set(id, poll);
    poll.arm();
    // As the real service: the store's orders first, with the position not read yet (null), then the state with the position.
    if (!this.pushTicketOrders(id, ticker)) return;
    if (this.positionNow(ticker) === null) return; // the position stays null: nothing follows
    if (this.refreshMs <= 0) {
      this.pushTicketPosition(id, ticker);
      return;
    }
    if (this.stopped) return;
    this.followUps.set(
      id,
      this.o.setTimer(() => {
        this.followUps.delete(id);
        if (this.tickets.get(id) === ticker) this.pushTicketPosition(id, ticker);
      }, this.refreshMs),
    );
  }

  /**
   * One read of the ticket's state, as the real service's: the orders are pushed with the position the subscription was last told, then
   * again with the new position when it differs.
   */
  private pushTicket(id: number, ticker: string): void {
    this.pushTicketOrders(id, ticker);
    this.pushTicketPosition(id, ticker);
  }

  /** The orders half: the state with the last told position. False when the store's orders can't be read: nothing is sent. */
  private pushTicketOrders(id: number, ticker: string): boolean {
    const state = this.ticketState(ticker, this.lastPositions.get(id) ?? null);
    if (state === null) return false;
    this.o.push({ type: 'ticket-state', id, state });
    return true;
  }

  /** The position half: read now; when it differs from the last told, the state is pushed again with it (nothing when the orders are unreadable). */
  private pushTicketPosition(id: number, ticker: string): void {
    const position = this.positionNow(ticker);
    const told = this.lastPositions.get(id) ?? null;
    this.lastPositions.set(id, position);
    if (position === told) return;
    const state = this.ticketState(ticker, position);
    if (state !== null) this.o.push({ type: 'ticket-state', id, state });
  }

  /** The ticket's position as the real `readPosition` gives it: null with no account, unreadable positions or a market the core can't read. */
  private positionNow(ticker: string): number | null {
    if (this.account === null || this.unreadable.positions === true || this.o.market(ticker) === null) return null;
    return this.positions.get(ticker)?.position ?? 0;
  }

  private ticketState(ticker: string, position: number | null): TicketState | null {
    if (this.unreadable.orders === true) return null;
    if (this.account === null) return { position: null, orders: [], others: 0, elsewhere: [], offered: 0 };
    const orders: TicketOrder[] = this.open.filter((c) => c.ticker === ticker).map(toTicketOrder);
    const others = this.elsewhereOrders.filter((e) => e.ticker === ticker).map(toTicketOther);
    return {
      position,
      orders,
      others: others.length,
      elsewhere: others.slice(-TICKET_ELSEWHERE_MAX),
      offered: 0,
    };
  }

  private context(ticker: string): CheckContext {
    return { market: this.o.market(ticker), feed: this.o.feed(), account: this.account, spent: this.spent, fee: this.fee, stopping: this.stopping };
  }

  /**
   * An unscripted take: refused with the place's words (nothing sent, no limit), or filled in full at the limit the press worked out (ticket-service.ts `take`),
   * which the answer carries. A take the checks passed always has its limit (the checks priced it); one that somehow has none is unknown, never a fill.
   */
  private takeAnswer(intent: TicketIntent): TicketTakeResult {
    const ctx = this.context(intent.ticker);
    const refusal = placeRefusal(intent, ctx, true);
    if (refusal !== null) return { kind: 'refused', reason: refusal };
    const limit = ctx.market === null ? undefined : slippageOf(intent, ctx.market);
    if (limit?.kind !== 'limit') return { kind: 'unknown' };
    return { kind: 'filled', filled: intent.count, left: 0, limit: limit.price };
  }

  private preview(intent: TicketIntent, take = false): TicketPreview {
    if (this.previewOverride !== null) return this.previewOverride;
    return previewOf(intent, this.context(intent.ticker), take);
  }

  /** Answers the held ticket-place now (as `place` would have at once); false when none is held. */
  releasePlace(): boolean {
    const held = this.heldPlace;
    this.heldPlace = null;
    if (held === null || this.stopped) return false;
    held();
    return true;
  }

  /**
   * `postOnly` as the message carries it: absent, or anything but `false`, is post-only (check 13's would-cross). The real core's validator refuses a
   * `postOnly` that isn't a boolean (`ticket-place: bad postOnly`) before check 13; the fake is laxer and still fails closed, and the window always sends
   * a boolean. A placed order sent without post-only that crosses fills at once, in full, at its own limit, as the fake's take answers a full fill: it
   * ends 'filled' and moves the position (`fill`), never resting. Kalshi fills it all or part; the fake's simplification is all.
   */
  private place(id: number, intent: TicketIntent, postOnly?: boolean): void {
    if (this.holdNextPlace) {
      this.holdNextPlace = false;
      this.heldPlace = () => this.place(id, intent, postOnly);
      return;
    }
    const scripted = this.nextPlace;
    this.nextPlace = null;
    const refusal = scripted === null ? placeRefusal(intent, this.context(intent.ticker), false, postOnly !== false) : null;
    const result: TicketPlaceResult = scripted ?? (refusal !== null ? { kind: 'refused', reason: refusal } : { kind: 'placed' });
    this.o.push({ type: 'ticket-place-result', id, result });
    if (result.kind !== 'placed') return;
    const preview = previewOf(intent, this.context(intent.ticker));
    const fillsAtOnce = postOnly === false && preview.kind === 'ok' && preview.wouldCross === true;
    this.counter += 1;
    const orderKey = `fa4e0000-0000-4000-8000-${String(this.counter).padStart(12, '0')}`;
    const bookSide = (intent.side === 'yes') === (intent.action === 'buy') ? 'bid' : 'ask';
    const yesPrice = intent.side === 'yes' ? intent.price : ONE_DOLLAR - intent.price;
    this.open.push({
      orderKey,
      ticker: intent.ticker,
      bookSide,
      yesPrice,
      count: intent.count,
      cost: costOf(intent),
      fee: this.fee,
      state: PLACED_STATE,
    });
    if (fillsAtOnce) this.fill(orderKey); // ended 'filled', the position moved, its cost kept in the day's
    else this.changed([intent.ticker]);
  }

  private cancel(id: number, orderKey: string): void {
    const scripted = this.nextCancel;
    this.nextCancel = null;
    const open = this.open.find((c) => c.orderKey === orderKey);
    // As the gateway: a improvedbroccoli order that has ended (refused, canceled or executed) is `ended`; a key it never had is `no-such-order`.
    const ended = this.endedOrders.some((e) => e.orderKey === orderKey);
    const result: TicketCancelResult =
      scripted ?? (open !== undefined ? { kind: 'canceled' } : { kind: 'not-sent', reason: ended ? 'ended' : 'no-such-order' });
    this.o.push({ type: 'ticket-cancel-result', id, result });
    if (result.kind === 'not-confirmed' && open !== undefined) {
      // The cancel was asked and not confirmed: the order is `cancel-asked` in the store, and stays open.
      open.state = 'cancel-asked';
      this.changed([open.ticker]);
      return;
    }
    if (result.kind !== 'canceled') return;
    const c = this.take(orderKey, 'canceled-by-improvedbroccoli');
    if (c !== undefined) this.changed([c.ticker]);
  }

  /**
   * A move by Kalshi's amend (fluffyfiesta's decision 29 point 1), the price in YES terms. Refused, in this order: a key that isn't one of improvedbroccoli's open orders
   * (`no-such-order`; an order placed elsewhere has none), a count above what rests (`amend-grows`), the same price and count (`no-change`), then the
   * place's checks on the moved order with post-only on whatever the toggle (`would-cross`), its own cost and fee taken out of the day's so that the caps
   * judge its new cost. A moved order keeps its key and counts at its largest cost, as the ledger counts an amended order.
   */
  private amend(id: number, orderKey: string, yesPrice: number, count: number): void {
    const c = this.open.find((x) => x.orderKey === orderKey);
    const result: TicketAmendResult = this.amendAnswer(c, yesPrice, count);
    this.o.push({ type: 'ticket-amend-result', id, result });
    if (result.kind !== 'amended' || c === undefined) return;
    c.cost = Math.max(c.cost, costOf(yesIntent(c, yesPrice, count)));
    c.yesPrice = yesPrice;
    c.count = count;
    this.changed([c.ticker]);
  }

  private amendAnswer(c: OpenOrder | undefined, yesPrice: number, count: number): TicketAmendResult {
    const refused = (reason: string): TicketAmendResult => ({ kind: 'refused', reason });
    if (c === undefined) return refused('no-such-order');
    if (count > c.count) return refused('amend-grows');
    if (yesPrice === c.yesPrice && count === c.count) return refused('no-change');
    const refusal = placeRefusal(yesIntent(c, yesPrice, count), { ...this.context(c.ticker), spent: this.spent - c.cost - c.fee });
    return refusal === null ? { kind: 'amended', filled: null, left: null } : refused(refusal);
  }

  // ---- the account ------------------------------------------------------------------------------------------------

  private accountSubscribe(id: number): void {
    if (this.stopped || this.has(id) || this.o.idInUse(id)) return;
    if (this.refuse.account !== undefined) {
      this.o.push({ type: 'error', id, message: this.refuse.account });
      return;
    }
    if (this.accounts.size >= MAX_ACCOUNT_SUBSCRIPTIONS) {
      this.o.push({ type: 'error', id, message: 'too many account subscriptions' });
      return;
    }
    this.accounts.add(id);
    if (this.accounts.size === 1) this.accountPoll.arm();
    this.o.push({ type: 'account-state', id, state: this.accountView() });
  }

  private accountView(): AccountView {
    const readAtMs = this.o.now();
    const account = this.account;
    if (account === null) {
      return { account: null, orders: null, elsewhere: null, elsewhereCount: null, positions: null, ended: null, readAtMs, funding: this.fundingNow(), day: null, balance: null };
    }
    const u = this.unreadable;
    const orders: AccountOrder[] | null =
      u.orders === true ? null : this.open.slice(0, ACCOUNT_ORDERS_MAX).map((c) => ({ ...toTicketOrder(c), ticker: c.ticker }));
    const newestFirst = [...this.elsewhereOrders].reverse();
    const positions: AccountPosition[] | null =
      u.positions === true
        ? null
        : [...this.positions.entries()]
            .map(([ticker, p]): AccountPosition => ({ ticker, position: p.position, marketExposure: p.marketExposure }))
            .sort((a, b) => (a.ticker < b.ticker ? -1 : a.ticker > b.ticker ? 1 : 0))
            .slice(0, ACCOUNT_POSITIONS_MAX);
    const ended: AccountEndedOrder[] | null =
      u.ended === true
        ? null
        : this.endedOrders.slice(0, ACCOUNT_ENDED_MAX).map((e) => ({
            ticker: e.ticker,
            side: e.side,
            action: e.action,
            price: e.price,
            count: e.count,
            how: e.how,
            endedAtMs: e.endedAtMs,
          }));
    return {
      account,
      orders,
      elsewhere: u.elsewhere === true ? null : newestFirst.slice(0, ACCOUNT_ELSEWHERE_MAX).map((e) => ({ ...e })),
      elsewhereCount: u.elsewhere === true ? null : newestFirst.length,
      positions,
      ended,
      readAtMs,
      funding: this.fundingNow(),
      day: this.day === null ? null : { ...this.day },
      balance: this.balance === null ? null : { ...this.balance, readAtMs },
    };
  }

  /**
   * The funding status as the real one words it (funding.ts): 'off' and 'waiting' come first, then the funding's own stops, where only a shutdown
   * comes before a press of the kill switch under way (`stopped`, `stopping`). Otherwise the status a script set.
   */
  private fundingNow(): FundingStatus | null {
    const f = this.funding;
    if (f === null || !this.stopping || f.state === 'off' || f.state === 'waiting' || (f.state === 'stopped' && f.stopReason === 'shutdown')) return f;
    return { ...f, state: 'stopped', stopReason: 'stopping' };
  }

  // ---- shared -----------------------------------------------------------------------------------------------------

  /** Removes an open order and records it as ended (newest first). */
  private take(orderKey: string, how: AccountEndedOrder['how']): OpenOrder | undefined {
    const i = this.open.findIndex((c) => c.orderKey === orderKey);
    if (i < 0) return undefined;
    const [c] = this.open.splice(i, 1);
    if (c === undefined) return undefined;
    this.endedOrders.unshift({
      ticker: c.ticker,
      side: 'yes',
      action: c.bookSide === 'bid' ? 'buy' : 'sell',
      price: c.yesPrice,
      count: c.count,
      how,
      endedAtMs: this.o.now(),
      bookSide: c.bookSide,
      orderKey: c.orderKey,
    });
    return c;
  }

  /**
   * Every change: a new ticket-state to the subscriptions of those markets, then a new account-state to each account subscription;
   * at once, or (refreshMs > 0) refreshMs later, once for the changes within the wait, as the real core's refresh.
   */
  private changed(tickers: string[]): void {
    if (this.stopped) return;
    if (this.refreshMs > 0) {
      if (this.tickets.size === 0 && this.accounts.size === 0) return; // nobody to push to
      for (const t of tickers) this.changedTickers.add(t);
      this.refresh.arm();
      return;
    }
    for (const [id, ticker] of [...this.tickets]) {
      if (tickers.includes(ticker)) this.pushTicket(id, ticker);
    }
    this.pushAccount();
  }
}

function toTicketOrder(c: OpenOrder): TicketOrder {
  return { orderKey: c.orderKey, side: 'yes', action: c.bookSide === 'bid' ? 'buy' : 'sell', price: c.yesPrice, count: c.count, state: c.state };
}

/** An open order as a YES intent at that price and count: a bid is a YES buy, an ask a YES sell. */
function yesIntent(c: OpenOrder, yesPrice: number, count: number): TicketIntent {
  return { ticker: c.ticker, side: 'yes', action: c.bookSide === 'bid' ? 'buy' : 'sell', price: yesPrice, count };
}

/** The ticket state's elsewhere orders carry the store's word (`accepted`); the account view's keep Kalshi's own (`resting`). */
function toTicketOther(e: AccountOtherOrder): TicketOtherOrder {
  return { side: e.side, action: e.action, price: e.price, count: e.count, state: PLACED_STATE };
}
