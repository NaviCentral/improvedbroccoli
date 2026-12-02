// The fake core's account half (KaDesk's decision 62): the account panel's messages, answered as the real core answers them, over a scenario a
// test sets up (positions, the app's own orders the ledger holds, orders placed elsewhere, fills). Not shipped; synthetic data only. The reply
// shapes are the real core's (packages/core/src/account/account-view.ts, data-channel.ts); the figures are simple stand-ins.
import { ACCOUNT_ELSEWHERE_MAX, ACCOUNT_ENDED_MAX, ACCOUNT_ORDERS_MAX, ACCOUNT_POSITIONS_MAX } from '@improvedbroccoli/protocol';
import type { AccountEndedOrder, AccountOrder, AccountOtherOrder, AccountPosition, AccountView, CoreToUi, UiToCore } from '@improvedbroccoli/protocol';

export interface FakeAccountOptions {
  /** A reply or push to the page. */
  push(message: CoreToUi): void;
  /** Unix ms. */
  now(): number;
  /** An id the fake core's own subscriptions use: a subscribe with it is dropped, as the data channel's `inUse`. */
  idInUse(id: number): boolean;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

/** The account view is pushed again this often while subscribed, as the real core's poll (`ACCOUNT_POLL_MS`). */
export const FAKE_ACCOUNT_POLL_MS = 10_000;

/** The most account subscriptions one page may hold (data-channel.ts). */
const MAX_ACCOUNT_SUBSCRIPTIONS = 4;

interface PositionRow {
  position: number;
  marketExposure: number | null;
}

type Ended = AccountEndedOrder & { orderKey: string };

export class FakeAccount {
  /** The trading account; null: no account, every list in the account view is null. */
  account: number | null = 0;
  /** Those lists are null in the account view. */
  unreadable: { orders?: boolean; elsewhere?: boolean; positions?: boolean; ended?: boolean } = {};
  /** When set, an account-subscribe is answered `error` with these words, and nothing is subscribed. */
  refuse: string | null = null;
  /** Kalshi's cash and portfolio value the account view carries (null, as the real core's before a balance read); a script sets it with `setBalance`. */
  balance: { cashMicro: number; portfolioMicro: number } | null = null;

  private readonly o: FakeAccountOptions;
  /** The app's own open orders the ledger holds, oldest first. */
  private readonly open: AccountOrder[] = [];
  private readonly positions = new Map<string, PositionRow>();
  private readonly elsewhereOrders: AccountOtherOrder[] = [];
  /** Newest first. */
  private readonly endedOrders: Ended[] = [];
  private readonly accounts = new Set<number>();
  /** Set by `stop()`: nothing is subscribed, pushed or armed after it. */
  private stopped = false;
  private pollHandle: unknown;

  constructor(o: FakeAccountOptions) {
    this.o = o;
  }

  /** An account subscription uses this id. */
  has(id: number): boolean {
    return this.accounts.has(id);
  }

  /** The app's open orders, oldest first. */
  get openOrders(): ReadonlyArray<{ orderKey: string; ticker: string }> {
    return this.open.map((c) => ({ orderKey: c.orderKey, ticker: c.ticker }));
  }

  /** The account panel's messages: answered, true. Anything else: false, nothing sent. */
  handle(m: UiToCore): boolean {
    switch (m.type) {
      case 'account-subscribe':
        this.subscribe(m.id);
        return true;
      case 'account-unsubscribe':
        if (this.accounts.delete(m.id) && this.accounts.size === 0) this.clearPoll();
        return true;
      default:
        return false;
    }
  }

  /** A new port: every account subscription is forgotten, nothing is sent. */
  dropSubscriptions(): void {
    this.accounts.clear();
    this.clearPoll();
  }

  /** The timer cleared, for good: a later subscribe, scenario call or timer arms and pushes nothing. */
  stop(): void {
    this.stopped = true;
    this.clearPoll();
  }

  // ---- the scenario -----------------------------------------------------------------------------------------------

  /** Sets the market's position (signed, 0.01-contract units); 0 removes it. */
  setPosition(ticker: string, position: number, marketExposure: number | null = null): void {
    if (position === 0) this.positions.delete(ticker);
    else this.positions.set(ticker, { position, marketExposure });
    this.pushAccount();
  }

  /** Sets the balance the account view carries (null: none read) and pushes the view now; its read time is the view's. */
  setBalance(balance: { cashMicro: number; portfolioMicro: number } | null): void {
    this.balance = balance === null ? null : { ...balance };
    this.pushAccount();
  }

  /** One of the app's own open orders, as the ledger holds it (its key must be new). */
  addOrder(order: AccountOrder): void {
    if (this.open.some((c) => c.orderKey === order.orderKey) || this.endedOrders.some((e) => e.orderKey === order.orderKey)) {
      throw new Error(`the fake account already holds the order ${order.orderKey}`);
    }
    this.open.push({ ...order });
    this.pushAccount();
  }

  /** An order placed on Kalshi's site. */
  addElsewhere(order: AccountOtherOrder): void {
    this.elsewhereOrders.push({ ...order });
    this.pushAccount();
  }

  /** Removes the oldest order placed elsewhere at that ticker and price. */
  removeElsewhere(ticker: string, price: number): boolean {
    const i = this.elsewhereOrders.findIndex((e) => e.ticker === ticker && e.price === price);
    if (i < 0) return false;
    this.elsewhereOrders.splice(i, 1);
    this.pushAccount();
    return true;
  }

  /** The app's open order executes: ended 'filled'; the position moves by its count in YES terms. */
  fill(orderKey: string): boolean {
    const c = this.take(orderKey, 'filled');
    if (c === undefined) return false;
    const was = this.positions.get(c.ticker);
    const bid = (c.side === 'yes') === (c.action === 'buy');
    const next = (was?.position ?? 0) + (bid ? c.count : -c.count);
    if (next === 0) this.positions.delete(c.ticker);
    else this.positions.set(c.ticker, { position: next, marketExposure: was?.marketExposure ?? null });
    this.pushAccount();
    return true;
  }

  /** The order ended by Kalshi or its site: ended 'canceled'. */
  endOutside(orderKey: string): boolean {
    const c = this.take(orderKey, 'canceled');
    if (c === undefined) return false;
    this.pushAccount();
    return true;
  }

  /** The account view, pushed now to every account subscription. */
  pushAccount(): void {
    if (this.stopped) return;
    for (const id of [...this.accounts]) this.o.push({ type: 'account-state', id, state: this.view() });
  }

  // ---- the view ---------------------------------------------------------------------------------------------------

  private subscribe(id: number): void {
    if (this.stopped || this.has(id) || this.o.idInUse(id)) return; // an id in use: dropped, as the data channel does
    if (this.refuse !== null) {
      this.o.push({ type: 'error', id, message: this.refuse });
      return;
    }
    if (this.accounts.size >= MAX_ACCOUNT_SUBSCRIPTIONS) {
      this.o.push({ type: 'error', id, message: 'too many account subscriptions' });
      return;
    }
    this.accounts.add(id);
    if (this.accounts.size === 1) this.armPoll();
    this.o.push({ type: 'account-state', id, state: this.view() });
  }

  /** One timer for every subscription, armed again at each tick while anyone is subscribed. */
  private armPoll(): void {
    if (this.stopped || this.pollHandle !== undefined) return;
    this.pollHandle = this.o.setTimer(() => {
      this.pollHandle = undefined;
      if (this.accounts.size === 0) return;
      this.armPoll();
      this.pushAccount();
    }, FAKE_ACCOUNT_POLL_MS);
  }

  private clearPoll(): void {
    if (this.pollHandle !== undefined) this.o.clearTimer(this.pollHandle);
    this.pollHandle = undefined;
  }

  private view(): AccountView {
    const readAtMs = this.o.now();
    const account = this.account;
    if (account === null) {
      return { account: null, orders: null, elsewhere: null, elsewhereCount: null, positions: null, ended: null, readAtMs, balance: null };
    }
    const u = this.unreadable;
    const orders: AccountOrder[] | null = u.orders === true ? null : this.open.slice(0, ACCOUNT_ORDERS_MAX).map((c) => ({ ...c }));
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
      balance: this.balance === null ? null : { ...this.balance, readAtMs },
    };
  }

  /** Removes an open order and records it as ended (newest first). */
  private take(orderKey: string, how: AccountEndedOrder['how']): AccountOrder | undefined {
    const i = this.open.findIndex((c) => c.orderKey === orderKey);
    if (i < 0) return undefined;
    const [c] = this.open.splice(i, 1);
    if (c === undefined) return undefined;
    this.endedOrders.unshift({ ticker: c.ticker, side: c.side, action: c.action, price: c.price, count: c.count, how, endedAtMs: this.o.now(), orderKey: c.orderKey });
    return c;
  }
}
