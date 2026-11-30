/**
 * Requests and live subscriptions over the data channel, on the current port only.
 *
 * Every request gets a fresh id from one counter (the data port's own `settings-load` takes its id from the same counter, so no two
 * messages of a page share an id), and the core's reply carries the same id. A request that gets no reply in time, or whose port is
 * replaced, ends with an error: it is never left waiting. A request given an abort signal can be cancelled: the core is then told to
 * stop its work (`cancel`), except for the ticket's requests, which the page never asks the core to stop.
 *
 * A live subscription outlives a port. When the port is lost the listener is told `reset` (what it held is old); when the next port
 * arrives (a restarted core, a reloaded page) every subscription still wanted is sent again on it. A push counts only if it comes
 * from the current port (the data port only forwards those) and carries the id of a subscription that is still wanted and the ticker
 * (or, for an event or a payoff, the event) that subscription asked for; anything else is dropped.
 *
 * No logging: tickers and prices never leave the page's state. Everything takes its timers as an argument, so it runs in Node tests.
 */
import type { AccountView, CoreToUi, EventLiveView, PayoffLeg, PayoffPresetSpec, PayoffView, Period, TicketState, UiToCore } from '@improvedbroccoli/protocol';
import type { Timers } from './data-port';

/** The part of a port this client sends on. */
export interface SendPort {
  postMessage(message: UiToCore): void;
}

/** What the data port needs from a client: the id counter and the port's life. */
export interface PortClient {
  nextId(): number;
  /** A new port is the current one: requests in flight on the old one fail, wanted subscriptions are sent again. */
  attach(port: SendPort): void;
  /** The current port is gone: requests in flight fail, subscriptions are told `reset`. */
  detach(): void;
  /** A message from the current port. */
  receive(data: unknown): void;
}

export const REQUEST_TIMEOUT_MS = 8000;

export type RequestFailure = 'timeout' | 'reset' | 'no-port' | 'refused' | 'unexpected' | 'cancelled';

/** The machine-readable kind of a refusal, when the core gave one (`code` on its error reply): the page matches on it, never on the words. */
export type RefusalCode = 'not-found';

export class RequestFailed extends Error {
  constructor(
    readonly reason: RequestFailure,
    message: string,
    readonly code?: RefusalCode,
  ) {
    super(message);
    this.name = 'RequestFailed';
  }
}

/** What a live subscription asks for. */
export interface LiveSpec {
  ticker: string;
  periodMinutes: Period;
  book: boolean;
  /** The forming bar is wanted (default true). A panel that shows only a quote says false. */
  bars?: boolean;
  bookLevels?: number;
  /** The core records the market (its trades, and its book if `book`). Absent, a quote-only subscription is not recorded. Sent as given. */
  record?: boolean;
}

/** What a subscription's listener hears: a push, the core's refusal (its own words), or the loss of the port (what was held is old). */
export type LiveEvent = { kind: 'push'; message: Extract<CoreToUi, { type: 'live' }> } | { kind: 'refused'; message: string } | { kind: 'reset' };

export type LiveListener = (event: LiveEvent) => void;

/** The part of the client a live panel uses, so a panel can be tested with a stand-in. */
export interface LiveClient {
  live(spec: LiveSpec, listener: LiveListener): () => void;
}

/**
 * What a ticket state subscription's listener hears: the market's state, the core's refusal (its own words; the core then holds
 * no subscription for that id), or the loss of the port (what was held is old).
 */
export type TicketStateEvent = { kind: 'state'; state: TicketState } | { kind: 'unavailable'; message: string } | { kind: 'reset' };

export type TicketStateListener = (event: TicketStateEvent) => void;

/**
 * What the account-wide panel's subscription hears: the account's view, the core's refusal (its own words; the core then holds no
 * subscription for that id), or the loss of the port (what was held is old).
 */
export type AccountStateEvent = { kind: 'state'; state: AccountView } | { kind: 'unavailable'; message: string } | { kind: 'reset' };

export type AccountStateListener = (event: AccountStateEvent) => void;

/** What a live event subscription asks for: the event, and whether the core records its markets (the event grid says false). */
export interface EventSpec {
  eventTicker: string;
  record: boolean;
}

/**
 * What an event subscription's listener hears: the event's whole view (at most 4 a second), the core's refusal (its own words; the
 * core then holds no subscription for that id: the caller asks again), or the loss of the port (what was held is old).
 */
export type EventLiveEvent = { kind: 'view'; view: EventLiveView } | { kind: 'unavailable'; message: string } | { kind: 'reset' };

export type EventLiveListener = (event: EventLiveEvent) => void;

/** What a live payoff preview asks for: an event, the legs to price and the preset cards' settings; the legs and the settings can change while it runs. */
export interface PayoffSpec {
  eventTicker: string;
  legs: PayoffLeg[];
  presets: PayoffPresetSpec[];
}

/**
 * What a payoff subscription's listener hears: the preview's whole view (at most 4 a second), the core's refusal (its own words; the
 * core then holds no subscription for that id, and the next change of legs or presets subscribes again), or the loss of the port.
 */
export type PayoffLiveEvent = { kind: 'view'; view: PayoffView } | { kind: 'unavailable'; message: string } | { kind: 'reset' };

export type PayoffLiveListener = (event: PayoffLiveEvent) => void;

/** A running payoff preview: new legs, new preset settings, and the way to stop (each safe to call after `close`). */
export interface PayoffHandle {
  setLegs(legs: PayoffLeg[]): void;
  setPresets(presets: PayoffPresetSpec[]): void;
  close(): void;
}

interface EventSub {
  spec: EventSpec;
  listener: EventLiveListener;
}

interface PayoffSub {
  spec: PayoffSpec;
  listener: PayoffLiveListener;
  /** The core refused the last subscribe, so it holds none for this id: the next change sends a subscribe, not an update. */
  refused: boolean;
}

/** The subscribe messages carry only the fields the protocol has, whatever else the spec object holds. */
const eventSubscribe = (id: number, spec: EventSpec): UiToCore => ({ type: 'event-subscribe', id, eventTicker: spec.eventTicker, record: spec.record });
const payoffSubscribe = (id: number, spec: PayoffSpec): UiToCore => ({ type: 'payoff-subscribe', id, eventTicker: spec.eventTicker, legs: spec.legs, presets: spec.presets });

/**
 * Copies of the legs and the presets with only the protocol's fields, so a caller changing its own arrays later can't change what is
 * sent again on a new port, and a field of the panel's own (one that can't be cloned, say) never goes over the port.
 */
const copyLegs = (legs: readonly PayoffLeg[]): PayoffLeg[] => legs.map((l) => ({ ticker: l.ticker, side: l.side, quantity: l.quantity, price: l.price }));
const copyPresets = (presets: readonly PayoffPresetSpec[]): PayoffPresetSpec[] => presets.map((p) => ({ kind: p.kind, from: p.from, to: p.to, quantity: p.quantity }));

type ReplyOf<K extends CoreToUi['type']> = Extract<CoreToUi, { type: K }>;

/** A request without its id; the client adds that. */
type Draft = UiToCore extends infer M ? (M extends { id: number } ? Omit<M, 'id'> : never) : never;

interface Waiting {
  expect: CoreToUi['type'];
  resolve: (reply: never) => void;
  reject: (err: Error) => void;
  timer: unknown;
  /** Stops listening to the request's abort signal (nothing when it has none): called however the request ends. */
  unlisten: () => void;
}

/** The ticket's requests: one may have reached the gateway, so the page never asks the core to stop one. */
const isTicketRequest = (draft: { type: string }): boolean => draft.type.startsWith('ticket-');

interface Sub {
  spec: LiveSpec;
  listener: LiveListener;
}

export class RequestClient implements PortClient, LiveClient {
  private nextIdValue = 1;
  private port: SendPort | null = null;
  private readonly waiting = new Map<number, Waiting>();
  private readonly lives = new Map<number, Sub>();
  private readonly tickets = new Map<number, { ticker: string; listener: TicketStateListener }>();
  private readonly accounts = new Map<number, { listener: AccountStateListener }>();
  private readonly events = new Map<number, EventSub>();
  private readonly payoffs = new Map<number, PayoffSub>();

  constructor(
    private readonly timers: Timers,
    private readonly timeoutMs: number = REQUEST_TIMEOUT_MS,
  ) {}

  nextId(): number {
    return this.nextIdValue++;
  }

  attach(port: SendPort): void {
    if (this.port !== null) this.detach();
    this.port = port;
    for (const [id, sub] of this.lives) this.send({ type: 'live-subscribe', id, ...sub.spec });
    for (const [id, sub] of this.tickets) this.send({ type: 'ticket-subscribe', id, ticker: sub.ticker });
    for (const id of this.accounts.keys()) this.send({ type: 'account-subscribe', id });
    for (const [id, sub] of this.events) this.send(eventSubscribe(id, sub.spec));
    for (const [id, sub] of this.payoffs) {
      sub.refused = false; // a new core holds none, refused or not: this subscribe carries the latest legs and presets
      this.send(payoffSubscribe(id, sub.spec));
    }
  }

  detach(): void {
    if (this.port === null) return;
    this.port = null;
    for (const [id, w] of [...this.waiting]) {
      this.waiting.delete(id);
      this.timers.clearTimeout(w.timer);
      w.unlisten();
      w.reject(new RequestFailed('reset', 'The connection to the core was reset.'));
    }
    for (const sub of [...this.lives.values()]) this.tell(sub, { kind: 'reset' });
    for (const sub of [...this.tickets.values()]) this.tellTicket(sub, { kind: 'reset' });
    for (const sub of [...this.accounts.values()]) this.tellAccount(sub, { kind: 'reset' });
    for (const sub of [...this.events.values()]) this.tellEvent(sub, { kind: 'reset' });
    for (const sub of [...this.payoffs.values()]) this.tellPayoff(sub, { kind: 'reset' });
  }

  /** Starts live data for a market. The listener hears pushes, a refusal or a reset. Returns the way to stop (safe to call twice). */
  live(spec: LiveSpec, listener: LiveListener): () => void {
    const id = this.nextId();
    this.lives.set(id, { spec: { ...spec }, listener });
    // Without a port nothing is sent yet: `attach` sends every subscription that is still wanted.
    this.send({ type: 'live-subscribe', id, ...spec });
    return () => {
      if (!this.lives.delete(id)) return;
      this.send({ type: 'live-unsubscribe', id });
    };
  }

  /**
   * Starts a market's ticket state (its position and improvedbroccoli's open orders in it). The listener hears the state now and at every change, the
   * core's refusal in its words (after which the core holds no subscription for it: the caller asks again), or a reset when the port goes
   * (the subscription is sent again on the next port). A push counts only from the current port and for an id still wanted. Returns the
   * way to stop (sends one `ticket-unsubscribe`; safe to call twice).
   */
  ticketState(ticker: string, listener: TicketStateListener): () => void {
    const id = this.nextId();
    this.tickets.set(id, { ticker, listener });
    // Without a port nothing is sent yet: `attach` sends every subscription that is still wanted.
    this.send({ type: 'ticket-subscribe', id, ticker });
    return () => {
      if (!this.tickets.delete(id)) return;
      this.send({ type: 'ticket-unsubscribe', id });
    };
  }

  /**
   * Starts the account-wide panel's view (step 14: improvedbroccoli's open orders in every market, the orders placed elsewhere, every position and
   * today's ended orders). The listener hears the view now and at every change, the core's refusal in its words (after which the core
   * holds no subscription for it: the caller asks again), or a reset when the port goes (the subscription is sent again on the next
   * port). A push counts only from the current port and for an id still wanted. Returns the way to stop (sends one `account-unsubscribe`;
   * safe to call twice).
   */
  accountState(listener: AccountStateListener): () => void {
    const id = this.nextId();
    this.accounts.set(id, { listener });
    // Without a port nothing is sent yet: `attach` sends every subscription that is still wanted.
    this.send({ type: 'account-subscribe', id });
    return () => {
      if (!this.accounts.delete(id)) return;
      this.send({ type: 'account-unsubscribe', id });
    };
  }

  /**
   * Starts live data for a whole event (its markets' prices, the sums and the values). The listener hears the view now and at every
   * change, the core's refusal in its words (after which the core holds no subscription for it: the caller asks again), or a reset when
   * the port goes (the subscription is sent again on the next port). A push counts only from the current port, for an id still wanted
   * and the event it asked for. Returns the way to stop (sends one `event-unsubscribe`; safe to call twice).
   */
  eventLive(spec: EventSpec, listener: EventLiveListener): () => void {
    const id = this.nextId();
    const sub: EventSub = { spec: { eventTicker: spec.eventTicker, record: spec.record }, listener };
    this.events.set(id, sub);
    // Without a port nothing is sent yet: `attach` sends every subscription that is still wanted.
    this.send(eventSubscribe(id, sub.spec));
    return () => {
      if (!this.events.delete(id)) return;
      this.send({ type: 'event-unsubscribe', id });
    };
  }

  /**
   * Starts a live payoff preview for an event, a list of legs and the preset cards' settings. The listener hears the view now and at
   * every change, the core's refusal in its words, or a reset when the port goes (on the next port it is sent again with the latest
   * legs and presets). `setLegs` and `setPresets` send the change as an update, or as a new subscribe when the core refused the last
   * one (it then holds none for this id). A push counts only from the current port, for an id still wanted and the event it asked for.
   * `close` sends one `payoff-unsubscribe`; every method is safe to call after it.
   */
  payoffLive(spec: PayoffSpec, listener: PayoffLiveListener): PayoffHandle {
    const id = this.nextId();
    const sub: PayoffSub = { spec: { eventTicker: spec.eventTicker, legs: copyLegs(spec.legs), presets: copyPresets(spec.presets) }, listener, refused: false };
    this.payoffs.set(id, sub);
    // Without a port nothing is sent yet: `attach` sends every subscription that is still wanted.
    this.send(payoffSubscribe(id, sub.spec));
    return {
      setLegs: (legs) => {
        if (this.payoffs.get(id) !== sub) return;
        sub.spec = { ...sub.spec, legs: copyLegs(legs) };
        this.change(id, sub, { type: 'payoff-legs', id, legs: sub.spec.legs });
      },
      setPresets: (presets) => {
        if (this.payoffs.get(id) !== sub) return;
        sub.spec = { ...sub.spec, presets: copyPresets(presets) };
        this.change(id, sub, { type: 'payoff-presets', id, presets: sub.spec.presets });
      },
      close: () => {
        if (this.payoffs.get(id) !== sub) return;
        this.payoffs.delete(id);
        this.send({ type: 'payoff-unsubscribe', id });
      },
    };
  }

  /**
   * Sends a request and waits for the reply of the expected type. Fails on the core's error, on a timeout, on a reset and with no port.
   * `timeoutMs` is this request's own wait (default: the client's).
   *
   * `signal`, when given, cancels the request: it fails at once as `cancelled`, and if it was sent and is still waited for, the core is
   * sent a `cancel` for its id, so it stops the work. One already aborted sends nothing. An abort after the request ended (answered,
   * timed out, reset) sends nothing. A ticket request ignores the signal: it may have reached the gateway, so the page never asks the core
   * to stop it, and it waits for its answer as before.
   */
  request<K extends CoreToUi['type']>(draft: Draft, expect: K, timeoutMs: number = this.timeoutMs, signal?: AbortSignal): Promise<ReplyOf<K>> {
    const cancelSignal = isTicketRequest(draft) ? undefined : signal;
    if (cancelSignal?.aborted) return Promise.reject(new RequestFailed('cancelled', 'The request was cancelled.'));
    if (this.port === null) return Promise.reject(new RequestFailed('no-port', 'The core is not connected.'));
    const id = this.nextId();
    return new Promise<ReplyOf<K>>((resolve, reject) => {
      let unlisten = (): void => {};
      const timer = this.timers.setTimeout(() => {
        if (!this.waiting.delete(id)) return;
        unlisten();
        reject(new RequestFailed('timeout', 'The core did not answer.'));
      }, timeoutMs);
      const waiting: Waiting = { expect, resolve: resolve as (reply: never) => void, reject, timer, unlisten: () => unlisten() };
      this.waiting.set(id, waiting);
      if (!this.send({ ...draft, id } as UiToCore)) {
        this.waiting.delete(id);
        this.timers.clearTimeout(timer);
        reject(new RequestFailed('no-port', 'The page could not send to the core.'));
        return;
      }
      if (cancelSignal) {
        const onAbort = (): void => {
          // Still waited for, so it went on the current port: a new port would have ended it as `reset` already.
          if (this.waiting.get(id) !== waiting) return;
          this.waiting.delete(id);
          this.timers.clearTimeout(timer);
          unlisten();
          this.send({ type: 'cancel', id });
          reject(new RequestFailed('cancelled', 'The request was cancelled.'));
        };
        cancelSignal.addEventListener('abort', onAbort, { once: true });
        unlisten = () => cancelSignal.removeEventListener('abort', onAbort);
      }
    });
  }

  /** How many requests wait for a reply (for tests). */
  get inFlight(): number {
    return this.waiting.size;
  }

  receive(data: unknown): void {
    if (typeof data !== 'object' || data === null) return;
    const m = data as { type?: unknown; id?: unknown; ticker?: unknown; message?: unknown; code?: unknown; state?: unknown; view?: unknown };
    if (typeof m.type !== 'string' || typeof m.id !== 'number') return;
    const event = this.events.get(m.id);
    if (event) {
      if (m.type === 'event-live') {
        // A view is for the event that subscription asked for: another event under its id is not trusted.
        if (isViewOf(m.view, event.spec.eventTicker)) this.tellEvent(event, { kind: 'view', view: m.view as EventLiveView });
      } else if (m.type === 'error') {
        this.tellEvent(event, { kind: 'unavailable', message: typeof m.message === 'string' ? m.message : '' });
      }
      return; // a subscription's id is never the answer to a request
    }
    const payoff = this.payoffs.get(m.id);
    if (payoff) {
      if (m.type === 'payoff-live') {
        if (isViewOf(m.view, payoff.spec.eventTicker)) {
          payoff.refused = false; // the core holds this subscription, so the next change is an update
          this.tellPayoff(payoff, { kind: 'view', view: m.view as PayoffView });
        }
      } else if (m.type === 'error') {
        payoff.refused = true; // the core holds none for this id now
        this.tellPayoff(payoff, { kind: 'unavailable', message: typeof m.message === 'string' ? m.message : '' });
      }
      return; // a subscription's id is never the answer to a request
    }
    const account = this.accounts.get(m.id);
    if (account) {
      if (m.type === 'account-state') {
        if (typeof m.state === 'object' && m.state !== null) this.tellAccount(account, { kind: 'state', state: m.state as AccountView });
      } else if (m.type === 'error') {
        this.tellAccount(account, { kind: 'unavailable', message: typeof m.message === 'string' ? m.message : '' });
      }
      return; // a subscription's id is never the answer to a request
    }
    const ticket = this.tickets.get(m.id);
    if (ticket) {
      if (m.type === 'ticket-state') {
        if (typeof m.state === 'object' && m.state !== null) this.tellTicket(ticket, { kind: 'state', state: m.state as TicketState });
      } else if (m.type === 'error') {
        this.tellTicket(ticket, { kind: 'unavailable', message: typeof m.message === 'string' ? m.message : '' });
      }
      return; // a subscription's id is never the answer to a request
    }
    const sub = this.lives.get(m.id);
    if (sub) {
      if (m.type === 'live') {
        // A push is for the market that subscription asked for: another ticker under its id is not trusted.
        if (m.ticker === sub.spec.ticker) this.tell(sub, { kind: 'push', message: data as Extract<CoreToUi, { type: 'live' }> });
      } else if (m.type === 'error') {
        this.tell(sub, { kind: 'refused', message: typeof m.message === 'string' ? m.message : '' });
      }
      return; // a subscription's id is never the answer to a request
    }
    const w = this.waiting.get(m.id);
    if (!w) return; // answered, timed out, cancelled, or never ours
    this.waiting.delete(m.id);
    this.timers.clearTimeout(w.timer);
    w.unlisten();
    if (m.type === 'error') {
      w.reject(new RequestFailed('refused', typeof m.message === 'string' ? m.message : 'The request failed.', m.code === 'not-found' ? 'not-found' : undefined));
    }
    else if (m.type === w.expect) w.resolve(data as never);
    else w.reject(new RequestFailed('unexpected', 'The core sent an unexpected reply.'));
  }

  /** Posts on the current port; false when there is none or it threw (the port is being replaced, or closed). */
  private send(message: UiToCore): boolean {
    if (this.port === null) return false;
    try {
      this.port.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }

  /** A payoff change: an update while the core holds the subscription, a new subscribe with the latest spec after it refused one. */
  private change(id: number, sub: PayoffSub, update: UiToCore): void {
    if (!sub.refused) {
      this.send(update);
      return;
    }
    // Without a port nothing is sent, and the flag stays: `attach` subscribes again anyway, with the latest legs and presets.
    if (this.send(payoffSubscribe(id, sub.spec))) sub.refused = false;
  }

  private tellEvent(sub: EventSub, event: EventLiveEvent): void {
    try {
      sub.listener(event);
    } catch {
      // The listener's own failure: nothing to do here.
    }
  }

  private tellPayoff(sub: PayoffSub, event: PayoffLiveEvent): void {
    try {
      sub.listener(event);
    } catch {
      // The listener's own failure: nothing to do here.
    }
  }

  private tellAccount(sub: { listener: AccountStateListener }, event: AccountStateEvent): void {
    try {
      sub.listener(event);
    } catch {
      // The listener's own failure: nothing to do here.
    }
  }

  private tellTicket(sub: { listener: TicketStateListener }, event: TicketStateEvent): void {
    try {
      sub.listener(event);
    } catch {
      // The listener's own failure: nothing to do here.
    }
  }

  /** A listener that throws must not keep the others from hearing. */
  private tell(sub: Sub, event: LiveEvent): void {
    try {
      sub.listener(event);
    } catch {
      // The listener's own failure: nothing to do here.
    }
  }
}

/** A pushed view that names the event its subscription asked for. */
function isViewOf(view: unknown, eventTicker: string): boolean {
  return typeof view === 'object' && view !== null && (view as { eventTicker?: unknown }).eventTicker === eventTicker;
}
