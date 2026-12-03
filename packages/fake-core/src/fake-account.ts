// The fake core's account half (KaDesk's decision 62): the account panel's messages, answered as the real core answers them, over a scenario a
// test sets up (positions, the account's resting orders, the balance, the perps account's positions, resting orders and equity). Not shipped; synthetic data only. The reply shapes are the real
// core's (packages/core/src/account/account-view.ts, data-channel.ts); the figures are simple stand-ins.
import { ACCOUNT_ORDERS_MAX, ACCOUNT_POSITIONS_MAX } from '@improvedbroccoli/protocol';
import type { AccountOrder, AccountPerpOrder, AccountPerpPosition, AccountPosition, AccountView, CoreToUi, UiToCore } from '@improvedbroccoli/protocol';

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

export class FakeAccount {
  /** The trading account; null: no account, every list in the account view is null. */
  account: number | null = 0;
  /** Those lists are null in the account view. */
  unreadable: { orders?: boolean; positions?: boolean; perpPositions?: boolean; perpOrders?: boolean } = {};
  /** When set, an account-subscribe is answered `error` with these words, and nothing is subscribed. */
  refuse: string | null = null;
  /** Kalshi's cash and portfolio value the account view carries (null, as the real core's before a balance read); a script sets it with `setBalance`. */
  balance: { cashMicro: number; portfolioMicro: number } | null = null;
  /** The perps account's equity the account view carries ($0.000001 units; null, none read); a script sets it with `setPerpEquity`. */
  perpEquity: number | null = null;

  private readonly o: FakeAccountOptions;
  /** The account's resting orders, oldest first, as Kalshi holds them. */
  private readonly orders: AccountOrder[] = [];
  private readonly positions = new Map<string, PositionRow>();
  /** The perps account's open positions, by ticker and subaccount. */
  private readonly perpPositions = new Map<string, AccountPerpPosition>();
  /** The perps account's resting orders, oldest first. */
  private readonly perpOrders: AccountPerpOrder[] = [];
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

  /** Sets a perps position (signed, 0.01-contract units; entry and P&L in $0.000001 units) in a subaccount (default the primary); 0 removes it. */
  setPerpPosition(ticker: string, position: number, entryPrice: number, unrealizedPnl = 0, subaccount = 0): void {
    const key = `${ticker} ${subaccount}`;
    if (position === 0) this.perpPositions.delete(key);
    else this.perpPositions.set(key, { ticker, subaccount, position, entryPrice, unrealizedPnl });
    this.pushAccount();
  }

  /** A resting perps order (its id must be new); `removePerpOrder` takes it away. */
  addPerpOrder(order: AccountPerpOrder): void {
    if (this.perpOrders.some((c) => c.orderId === order.orderId)) throw new Error(`the fake account already holds the perps order ${order.orderId}`);
    this.perpOrders.push({ ...order });
    this.pushAccount();
  }

  removePerpOrder(orderId: string): boolean {
    const i = this.perpOrders.findIndex((c) => c.orderId === orderId);
    if (i < 0) return false;
    this.perpOrders.splice(i, 1);
    this.pushAccount();
    return true;
  }

  /** Sets the perps account's equity the view carries (null: none read) and pushes the view now. */
  setPerpEquity(equity: number | null): void {
    this.perpEquity = equity;
    this.pushAccount();
  }

  /** A resting order of the account's, as Kalshi lists it (its id must be new). */
  addOrder(order: AccountOrder): void {
    if (this.orders.some((c) => c.orderId === order.orderId)) throw new Error(`the fake account already holds the order ${order.orderId}`);
    this.orders.push({ ...order });
    this.pushAccount();
  }

  /** The order is gone from Kalshi (filled, cancelled, whichever); the position is moved with `setPosition`. */
  removeOrder(orderId: string): boolean {
    const i = this.orders.findIndex((c) => c.orderId === orderId);
    if (i < 0) return false;
    this.orders.splice(i, 1);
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
    if (account === null) return { account: null, orders: null, ordersCount: null, positions: null, readAtMs, balance: null, perpPositions: null, perpOrders: null, perpOrdersCount: null, perpEquity: null };
    const u = this.unreadable;
    // Newest first, the first ACCOUNT_ORDERS_MAX; the count is of them all, as the real core's.
    const newestFirst = [...this.orders].reverse();
    const orders: AccountOrder[] | null = u.orders === true ? null : newestFirst.slice(0, ACCOUNT_ORDERS_MAX).map((c) => ({ ...c }));
    const positions: AccountPosition[] | null =
      u.positions === true
        ? null
        : [...this.positions.entries()]
            .map(([ticker, p]): AccountPosition => ({ ticker, position: p.position, marketExposure: p.marketExposure }))
            .sort((a, b) => (a.ticker < b.ticker ? -1 : a.ticker > b.ticker ? 1 : 0))
            .slice(0, ACCOUNT_POSITIONS_MAX);
    return {
      account,
      orders,
      ordersCount: u.orders === true ? null : newestFirst.length,
      positions,
      readAtMs,
      balance: this.balance === null ? null : { ...this.balance, readAtMs },
      perpPositions:
        u.perpPositions === true
          ? null
          : [...this.perpPositions.values()]
              .map((p) => ({ ...p }))
              .sort((a, b) => (a.ticker < b.ticker ? -1 : a.ticker > b.ticker ? 1 : a.subaccount - b.subaccount))
              .slice(0, ACCOUNT_POSITIONS_MAX),
      perpOrders: u.perpOrders === true ? null : [...this.perpOrders].reverse().slice(0, ACCOUNT_ORDERS_MAX).map((c) => ({ ...c })),
      perpOrdersCount: u.perpOrders === true ? null : this.perpOrders.length,
      perpEquity: this.perpEquity,
    };
  }
}
