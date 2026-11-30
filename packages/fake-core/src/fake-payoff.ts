/**
 * The fake core's payoff side (KaDesk's decision 62): the payoff preview's live subscriptions (`payoff-subscribe`, `payoff-legs`,
 * `payoff-presets`, `payoff-unsubscribe`). Not money path, never shipped, synthetic data only. Each answer follows the real core's:
 * `DataChannel.handle` (packages/core/src/data-channel.ts) and `payoffSubscribe`, `payoffLegs` and `payoffPresets` in
 * packages/core/src/events/event-live.ts, which build the view with `buildPayoffView` (events/payoff-view.ts).
 *
 * A test sets what an event's payoff subscriptions are answered with: `core.payoff.set(eventTicker, spec)`, where `spec` is the view's
 * fields other than `eventTicker` and `legs` (`payoffView(...)` builds a whole view, whose own event and legs are then replaced), or a
 * function of the legs and the preset cards' settings the page sent that returns them. The fake never computes the figures. The rules:
 *
 * - **The view pushed** always carries the subscription's event and the legs the page last sent (the panel compares the view's legs
 *   with its own); the rest is the spec's.
 * - **An event the test has not set** (or has cleared) is answered as the real core answers an event it has no fresh read of: the view
 *   `emptyPayoffView` builds, every figure withheld as `no-fresh-event-read`, the preset cards too when the page asked for any.
 * - **Pushes:** a subscribe pushes at once; a `set` pushes at once to each running subscription of the event, a `payoff-legs` or
 *   `payoff-presets` to its own subscription, each only when the view differs from that subscription's last push (the real core
 *   compares the views' JSON); a `clear` pushes nothing (the page keeps what it last had), and the subscription's next push is the
 *   unread view. An unsubscribe stops it.
 * - **The channel's rules:** a subscribe whose id any subscription holds is dropped; `FakeCore.refusePayoff` refuses it with its words
 *   (the real core's are `EVENTS_UNAVAILABLE`, 'live data is not available', for a core with no event service); at the shared limit of
 *   100 live, event and payoff subscriptions it is refused `TOO_MANY_LIVE`. A `payoff-legs` or `payoff-presets` for an id that isn't a
 *   running payoff subscription is dropped without an answer, as is a `payoff-unsubscribe` for one.
 *
 * Where it differs from the real core, knowingly: there are no timers, so every push is at once: the real core's cap of 4 pushes a
 * second (a 250 ms tick) and its once-a-second rebuild are not played, and two changes in a row push twice where the real core may
 * push only the second. The payoff and event sides don't share an event: `core.events.set` changes no payoff view and `core.payoff.set`
 * no grid view (the real core builds both from one read). `refusePayoff` refuses payoff subscribes alone, where the real core's missing
 * event service refuses the event and payoff subscribes together (a test wanting that sets `refuseEvents` too). An event the test has
 * not set is never `event-not-found` (a test sets `emptyPayoffView(..., 'event-not-found')` for that). A spec function that throws
 * reaches the caller (`FakeCore.faults` for a page's message), where the real core logs the failure and pushes nothing.
 */
import type { CoreToUi, PayoffFigures, PayoffLeg, PayoffPresetCard, PayoffPresetKind, PayoffPresetSpec, PayoffPresets, PayoffView } from '@improvedbroccoli/protocol';
import { MAX_LIVE_SUBSCRIPTIONS, TOO_MANY_LIVE } from './fake-events';

/** The view's fields a test sets: everything but the event and the legs, which are always the subscription's. */
export type PayoffFields = Omit<PayoffView, 'eventTicker' | 'legs'>;
/** What `set` takes: the fields, or a function of the legs and the preset cards' settings the page sent that returns them. */
export type PayoffSpec = PayoffFields | ((legs: PayoffLeg[], presets: PayoffPresetSpec[]) => PayoffFields);

export interface FakePayoffOptions {
  push(message: CoreToUi): void;
  /** An id another kind of subscription of the fake core holds: a payoff subscribe with it is dropped (data-channel.ts `inUse`). */
  idInUse(id: number): boolean;
  /** How many live and event subscriptions of the fake core are running (they share the 100 limit with the payoff ones). */
  otherLiveCount(): number;
  /** The words a payoff subscribe is refused with, or null: `FakeCore.refusePayoff`. */
  refusal(): string | null;
}

interface PayoffSub {
  eventTicker: string;
  legs: PayoffLeg[];
  presets: PayoffPresetSpec[];
  /** The JSON of the last view pushed, as the real subscription's `lastPushed`. */
  lastPushed: string | null;
}

// ---- the builders ------------------------------------------------------------------------------------------------

/** The builders' line: two outcomes split at this strike, the first resolving YES on `${eventTicker}-A`, the second on `-B`. */
const STRIKE = '50';
const LOWER_RANGE = { lower: null, upper: { value: STRIKE, inclusive: false } };
const UPPER_RANGE = { lower: { value: STRIKE, inclusive: true }, upper: null };
/** The builders' book: the A market's YES at 4700 bid, 5100 ask (price units, $0.0001), as event-view.ts's defaults. */
const ASK = 5100;
const BID = 4700;
/** A fee bound of 2 cents a contract, in money units ($0.000001) per 0.01 contract: synthetic, not Kalshi's rounding. */
const FEE_PER_UNIT = 200;
/** $1 a contract, in money units per 0.01 contract. */
const PAYOUT_PER_UNIT = 10_000;
/** The builders' leg: one contract (100 units of 0.01) of YES on the A market at the live book. */
const QUANTITY = 100;

const legA = (eventTicker: string, quantity = QUANTITY): PayoffLeg => ({ ticker: `${eventTicker}-A`, side: 'yes', quantity, price: null });

/**
 * The figures of one leg, a contract of YES on `${eventTicker}-A` at the ask (5100), on a two-outcome bracket (A below the strike, B at
 * or above it) the market prices 50/50: cost $0.53 with the fee bound, settling +$0.47 on A and -$0.53 on B, close-now at the bid (4700),
 * the market's odds priced (`power`), the owner's withheld as `no-probability`, no interest. Money in money units ($0.000001). `over`
 * replaces any field.
 */
export function payoffFigures(eventTicker: string, over: Partial<PayoffFigures> = {}): PayoffFigures {
  const price = QUANTITY * ASK;
  const feeBound = QUANTITY * FEE_PER_UNIT;
  const cost = price + feeBound;
  const payout = QUANTITY * PAYOUT_PER_UNIT;
  const proceeds = QUANTITY * BID;
  const value = proceeds - feeBound;
  const settleA = payout - cost;
  const settleB = -cost;
  return {
    outcomes: [
      { ...LOWER_RANGE, yes: [`${eventTicker}-A`], payout, settle: settleA, market: 0.5, mine: null },
      { ...UPPER_RANGE, yes: [`${eventTicker}-B`], payout: 0, settle: settleB, market: 0.5, mine: null },
    ],
    orders: [{ ticker: `${eventTicker}-A`, side: 'yes', quantity: QUANTITY, typedPrice: null, price, feeBound, cost }],
    cost,
    closeNow: { kind: 'value', value: { proceeds, feeBound, value, pnl: value - cost } },
    maxProfit: settleA,
    maxLoss: settleB,
    breakevens: [{ value: STRIKE, inclusive: false }],
    market: { kind: 'value', value: { pProfit: 0.5, expected: 0.5 * settleA + 0.5 * settleB, total: 1, source: 'fair', method: 'power', adjusted: false } },
    mine: { kind: 'withheld', reason: 'no-probability' },
    interest: null,
    ...over,
  };
}

/** One preset card per setting, on the builders' line: each with one build (YES on the A market at the card's size), the cheapest, no narrowing. */
type PresetLine = PayoffPresets['line'];

/** The builders' line: two outcomes, below 50 and 50 or above, at 50% each. */
const TWO_OUTCOMES: PresetLine = [
  { ...LOWER_RANGE, market: 0.5 },
  { ...UPPER_RANGE, market: 0.5 },
];

/**
 * The cards on `line` (the builders' two outcomes unless given): each setting's target worked out by the real core's rule
 * (`resolveTarget` below), a card withheld `input-invalid` when the settings make no target, else one build (YES on the A market at the
 * card's size).
 */
export function payoffPresets(eventTicker: string, specs: PayoffPresetSpec[], line: PresetLine = TWO_OUTCOMES): PayoffPresets {
  const market = line.every((o) => o.market !== null) ? line.map((o) => o.market as number) : null;
  return {
    line: line.map((o) => ({ ...o })),
    cards: specs.map((s) => {
      const target = resolveTarget(s.kind, s.from, s.to, line.length, market);
      return target === null ? { kind: 'withheld' as const, reason: 'input-invalid' } : { kind: 'value' as const, value: presetCard(eventTicker, s, target) };
    }),
  };
}

/**
 * The real core's target for a card's settings on a line of `n` outcomes (packages/core/src/pricing/presets.ts `resolveTarget`, kept in
 * step by hand: the fake core doesn't import the real one): a null end the kind uses defaults from the market's probabilities (a level
 * at the median edge, a range on the likeliest outcome and one on each side, "not" on the likeliest; the line's middle without them);
 * null when the target is no outcome or every outcome, or off the line.
 */
function resolveTarget(kind: PayoffPresetKind, from: number | null, to: number | null, n: number, market: readonly number[] | null): { from: number; to: number } | null {
  if (!Number.isInteger(n) || n < 2) return null;
  const usable = market !== null && market.length === n && market.every((p) => Number.isFinite(p)) ? market : null;
  const medianEdge = (): number => {
    if (usable === null) return Math.max(1, Math.floor(n / 2));
    let below = 0;
    for (let k = 1; k < n; k++) {
      below += usable[k - 1]!;
      if (below >= 0.5 - 1e-9) return k;
    }
    return n - 1;
  };
  const likeliest = (): number => {
    if (usable === null) return Math.floor(n / 2);
    let best = 0;
    for (let i = 1; i < n; i++) if (usable[i]! > usable[best]!) best = i;
    return best;
  };
  const isIndex = (v: number): boolean => Number.isInteger(v) && v >= 0 && v < n;
  switch (kind) {
    case 'above': {
      const f = from ?? medianEdge();
      return Number.isInteger(f) && f >= 1 && f <= n - 1 ? { from: f, to: n - 1 } : null;
    }
    case 'below': {
      const t = to ?? medianEdge() - 1;
      return Number.isInteger(t) && t >= 0 && t <= n - 2 ? { from: 0, to: t } : null;
    }
    case 'not': {
      const f = from ?? likeliest();
      return isIndex(f) ? { from: f, to: f } : null;
    }
    case 'inside':
    case 'outside': {
      const m = likeliest();
      let f = from ?? Math.max(0, m - 1);
      let t = to ?? Math.min(n - 1, m + 1);
      if (from === null && to !== null) f = Math.min(f, t);
      if (to === null && from !== null) t = Math.max(t, f);
      if (f === 0 && t === n - 1) {
        if (to === null) t = n - 2;
        else if (from === null) f = 1;
      }
      return !isIndex(f) || !isIndex(t) || f > t || (f === 0 && t === n - 1) ? null : { from: f, to: t };
    }
  }
}

function presetCard(eventTicker: string, s: PayoffPresetSpec, target: { from: number; to: number }): PayoffPresetCard {
  const cost = s.quantity * (ASK + FEE_PER_UNIT);
  const maxProfit = s.quantity * PAYOUT_PER_UNIT - cost;
  return {
    spec: { kind: s.kind, from: target.from, to: target.to, quantity: s.quantity },
    builds: [
      {
        legs: [legA(eventTicker, s.quantity)],
        figures: {
          kind: 'value',
          value: {
            cost,
            guaranteed: 0,
            net: cost,
            maxProfit,
            maxLoss: -cost,
            market: { kind: 'value', value: { pProfit: 0.5, expected: 0.5 * maxProfit - 0.5 * cost, total: 1 } },
            mine: { kind: 'withheld', reason: 'no-probability' },
          },
        },
        refusedLeg: null,
      },
    ],
    cheapest: 0,
    narrowing: null,
  };
}

/**
 * A whole view, of the builders' event: a proven bracket of two markets (`${eventTicker}-A` and `-B`, labelled `Outcome …` as
 * event-view.ts's rows), the one leg `payoffFigures` prices and its figures, nothing held, the owner's file ready, no preset cards.
 * `over` replaces any field. Handed to `set`, its event and legs are replaced by the subscription's.
 */
export function payoffView(eventTicker: string, over: Partial<PayoffView> = {}): PayoffView {
  return {
    eventTicker,
    kind: 'bracket',
    legs: [legA(eventTicker)],
    markets: [
      { ticker: `${eventTicker}-A`, label: `Outcome ${eventTicker}-A` },
      { ticker: `${eventTicker}-B`, label: `Outcome ${eventTicker}-B` },
    ],
    figures: { kind: 'value', value: payoffFigures(eventTicker) },
    refusedLeg: null,
    holdsAny: false,
    ownerState: 'ready',
    presets: null,
    ...over,
  };
}

/**
 * The view the real core builds with no event context (payoff-view.ts `buildPayoffView`): no kind, no markets, nothing known held, the
 * owner's state `ready`, the figures withheld for `reason`, and the preset cards null with no settings, else withheld for it too.
 * `no-fresh-event-read` is the answer for an event with no fresh read (an event the test has not set); `event-not-found` for an event
 * Kalshi no longer has.
 */
export function emptyPayoffView(eventTicker: string, legs: PayoffLeg[], presets: PayoffPresetSpec[], reason: 'no-fresh-event-read' | 'event-not-found' = 'no-fresh-event-read'): PayoffView {
  return {
    eventTicker,
    kind: null,
    legs: legs.map((l) => ({ ...l })),
    figures: { kind: 'withheld', reason },
    refusedLeg: null,
    markets: [],
    holdsAny: null,
    ownerState: 'ready',
    presets: presets.length === 0 ? null : { kind: 'withheld', reason },
  };
}

// ---- the subscriptions -------------------------------------------------------------------------------------------

export class FakePayoff {
  private readonly o: FakePayoffOptions;
  private readonly specs = new Map<string, PayoffSpec>();
  private readonly subs = new Map<number, PayoffSub>();
  private stopped = false;

  constructor(o: FakePayoffOptions) {
    this.o = o;
  }

  /** Sets (or replaces) what the event's payoff subscriptions are answered with, and pushes at once to each whose view it changes. */
  set(eventTicker: string, spec: PayoffSpec): void {
    this.specs.set(eventTicker, typeof spec === 'function' ? spec : structuredClone(spec));
    for (const [id, sub] of this.subs) if (sub.eventTicker === eventTicker) this.flush(id, sub);
  }

  /** Forgets the event's spec: nothing is pushed now; the next push of its subscriptions (and a later subscribe) is the unread view. */
  clear(eventTicker: string): void {
    this.specs.delete(eventTicker);
  }

  /** The running payoff subscriptions: their ids and events, and the legs and preset settings the page last sent (copies). */
  subscriptions(): Array<{ id: number; eventTicker: string; legs: PayoffLeg[]; presets: PayoffPresetSpec[] }> {
    return [...this.subs].map(([id, s]) => ({ id, eventTicker: s.eventTicker, legs: structuredClone(s.legs), presets: structuredClone(s.presets) }));
  }

  /** True when `id` is a running payoff subscription (the id is in use for the other kinds). */
  has(id: number): boolean {
    return this.subs.has(id);
  }

  /** How many payoff subscriptions are running (they count with the live and event ones toward the 100 limit). */
  get size(): number {
    return this.subs.size;
  }

  /** Every payoff subscription forgotten (a new port); the specs are kept. */
  dropSubscriptions(): void {
    this.subs.clear();
  }

  stop(): void {
    this.stopped = true;
    this.subs.clear();
  }

  /** `payoff-subscribe`: data-channel.ts. An id in use is dropped; refused as the real core refuses; else the view is pushed at once. */
  subscribe(id: number, eventTicker: string, legs: PayoffLeg[], presets: PayoffPresetSpec[]): void {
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
    const sub: PayoffSub = { eventTicker, legs: structuredClone(legs), presets: structuredClone(presets), lastPushed: null };
    this.subs.set(id, sub);
    this.flush(id, sub);
  }

  /** `payoff-legs`: replaces the subscription's legs and pushes if the view changed; an id that isn't a payoff subscription is dropped. */
  setLegs(id: number, legs: PayoffLeg[]): void {
    const sub = this.subs.get(id);
    if (sub === undefined) return;
    sub.legs = structuredClone(legs);
    this.flush(id, sub);
  }

  /** `payoff-presets`: replaces the preset cards' settings and pushes if the view changed; an id that isn't a payoff subscription is dropped. */
  setPresets(id: number, presets: PayoffPresetSpec[]): void {
    const sub = this.subs.get(id);
    if (sub === undefined) return;
    sub.presets = structuredClone(presets);
    this.flush(id, sub);
  }

  /** `payoff-unsubscribe`: an id that isn't a running payoff subscription is ignored (data-channel.ts `endSubscription`). */
  unsubscribe(id: number): void {
    this.subs.delete(id);
  }

  /** Builds the subscription's view and pushes it if it differs from the last one pushed (event-live.ts `flush`). */
  private flush(id: number, sub: PayoffSub): void {
    const view = this.viewOf(sub);
    const text = JSON.stringify(view);
    if (text === sub.lastPushed) return;
    sub.lastPushed = text;
    this.o.push({ type: 'payoff-live', id, view });
  }

  /** The spec's fields with the subscription's event and legs, in the protocol's order; the unread view for an event not set. */
  private viewOf(sub: PayoffSub): PayoffView {
    const spec = this.specs.get(sub.eventTicker);
    if (spec === undefined) return emptyPayoffView(sub.eventTicker, sub.legs, sub.presets);
    const f = structuredClone(typeof spec === 'function' ? spec(structuredClone(sub.legs), structuredClone(sub.presets)) : spec);
    return {
      eventTicker: sub.eventTicker,
      kind: f.kind,
      legs: structuredClone(sub.legs),
      markets: f.markets,
      figures: f.figures,
      refusedLeg: f.refusedLeg,
      holdsAny: f.holdsAny,
      ownerState: f.ownerState,
      presets: f.presets,
    };
  }
}
