/**
 * What the Payoff panel holds and says: the draft legs the owner builds, their conversion to the exact units the core takes,
 * and the words of the core's `PayoffView`: the one sentence on top, what each leg's row says, the summary and the outcome lines, and
 * whether the view is still the one for the legs sent now. The core computes every number; this reads the owner's text, and
 * chooses and words what comes back. No React here, so it is tested in Node; the Payoff panel draws it.
 *
 * Units, as everywhere in the protocol: prices in $0.0001 units, sizes in 0.01-contract units, money in $0.000001 units. The owner's
 * text is converted digit by digit, never by a floating-point product, so "41.5" cents is exactly 4150 price units.
 */
import { MAX_PAYOFF_LEGS, MAX_PAYOFF_PRICE, MAX_PAYOFF_QUANTITY, type PayoffLeg, type PayoffRangeEnd, type PayoffView, type ValueFigure } from '@improvedbroccoli/protocol';
import { MINUS } from './theme/numbers';
import { NONE, reasonPhrase } from './value-model';

/** A leg as the owner is building it. `priceText` is the typed price in cents, or '' for the live book. */
export interface DraftLeg {
  key: string;
  ticker: string;
  side: 'yes' | 'no';
  /** In 0.01-contract units. */
  quantity: number;
  priceText: string;
}

const MIN_QUANTITY = 1;
const MAX_QUANTITY = MAX_PAYOFF_QUANTITY;
const MIN_PRICE = 1;
const MAX_PRICE = MAX_PAYOFF_PRICE;

// ---- Reading the owner's text ------------------------------------------------------------------------------------------------

type Read = { ok: true; value: number } | { ok: false; problem: string };

/** Decimal text as a whole count of hundredths (at most two decimals, at most `maxInt` integer digits): "2.5" is 250. Undefined when it isn't one. */
function hundredths(text: string, maxInt: number): { value: number } | { problem: 'format' | 'decimals' | 'digits' } {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(text);
  if (!m || (m[1] === '' && (m[2] ?? '') === '')) return { problem: 'format' };
  const int = m[1]!;
  const frac = m[2] ?? '';
  if (frac.length > 2) return { problem: 'decimals' };
  if (int.replace(/^0+/, '').length > maxInt) return { problem: 'digits' };
  return { value: Number(int || '0') * 100 + Number(frac.padEnd(2, '0')) };
}

const QUANTITY_RANGE = `From ${MIN_QUANTITY / 100} to ${(MAX_QUANTITY / 100).toLocaleString('en-US')} contracts.`;
const PRICE_RANGE = `From ${MIN_PRICE / 100} to ${MAX_PRICE / 100} cents.`;

/** A size in contracts (up to two decimals) as 0.01-contract units. */
function readQuantity(text: string): Read {
  const r = hundredths(text.trim(), 9);
  if ('problem' in r) {
    if (r.problem === 'decimals') return { ok: false, problem: 'At most 2 decimals (hundredths of a contract).' };
    if (r.problem === 'digits') return { ok: false, problem: QUANTITY_RANGE };
    return { ok: false, problem: 'Not a number of contracts. Write it like 2 or 2.5.' };
  }
  return r.value >= MIN_QUANTITY && r.value <= MAX_QUANTITY ? { ok: true, value: r.value } : { ok: false, problem: QUANTITY_RANGE };
}

/** A typed price in cents (up to two decimals) as price units: "41.5" is 4150. */
function readPrice(text: string): Read {
  const r = hundredths(text.trim(), 2);
  if ('problem' in r) {
    if (r.problem === 'decimals') return { ok: false, problem: 'At most 2 decimals (hundredths of a cent).' };
    if (r.problem === 'digits') return { ok: false, problem: PRICE_RANGE };
    return { ok: false, problem: 'Not a price. Write cents, like 41.5.' };
  }
  return r.value >= MIN_PRICE && r.value <= MAX_PRICE ? { ok: true, value: r.value } : { ok: false, problem: PRICE_RANGE };
}

// ---- Editing the legs --------------------------------------------------------------------------------------------------------

const KEY = /^leg-(\d+)$/;

/** A key no draft leg uses. */
const newKey = (legs: readonly DraftLeg[]): string => `leg-${legs.reduce((n, l) => Math.max(n, Number(KEY.exec(l.key)?.[1] ?? 0)), 0) + 1}`;

/**
 * Adds a leg. A leg on the same market and side that still takes the live book (no typed price, or only spaces) grows by the quantity
 * instead; a leg with a typed price is a "what if" of its own and is left alone.
 */
export function addLeg(legs: readonly DraftLeg[], leg: { ticker: string; side: 'yes' | 'no'; quantity: number }): DraftLeg[] {
  const at = legs.findIndex((l) => l.ticker === leg.ticker && l.side === leg.side && l.priceText.trim() === '');
  if (at >= 0) return legs.map((l, i) => (i === at ? { ...l, quantity: l.quantity + leg.quantity } : l));
  return [...legs, { key: newKey(legs), ticker: leg.ticker, side: leg.side, quantity: leg.quantity, priceText: '' }];
}

/** Sets a leg's size from the owner's text (contracts). Text that can't be read leaves the leg as it was and says why. */
export function setQuantity(legs: readonly DraftLeg[], key: string, text: string): { legs: DraftLeg[]; problem: string | null } {
  const r = readQuantity(text);
  if (!r.ok) return { legs: [...legs], problem: r.problem };
  return { legs: legs.map((l) => (l.key === key ? { ...l, quantity: r.value } : l)), problem: null };
}

/** A size in 0.01-contract units as the contracts typed: 250 is "2.5". */
export const sizeText = (quantity: number): string => String(quantity / 100);

/** Reads a typed size (contracts) by the legs' own rule: the size in 0.01-contract units, or why it can't be read. */
export function readSize(typed: string): { quantity: number | null; problem: string | null } {
  const r = readQuantity(typed);
  return r.ok ? { quantity: r.value, problem: null } : { quantity: null, problem: r.problem };
}

/**
 * The legs "Use these legs" puts in the panel in place of its own: each of the build's legs at its own
 * size, on the live book (no typed price), with fresh keys.
 */
export function legsFromBuild(legs: readonly { ticker: string; side: 'yes' | 'no'; quantity: number }[]): DraftLeg[] {
  return legs.reduce<DraftLeg[]>((all, l) => addLeg(all, { ticker: l.ticker, side: l.side, quantity: l.quantity }), []);
}

/** Keeps the typed price as it was typed, so it can be corrected; '' is the live book. It is read when the legs are sent (`wireLegs`). */
export function setPrice(legs: readonly DraftLeg[], key: string, text: string): DraftLeg[] {
  return legs.map((l) => (l.key === key ? { ...l, priceText: text } : l));
}

export function removeLeg(legs: readonly DraftLeg[], key: string): DraftLeg[] {
  return legs.filter((l) => l.key !== key);
}

// ---- What is sent ------------------------------------------------------------------------------------------------------------

export type Tone = 'up' | 'down' | 'flat';

/** What is wrong with a draft leg that isn't sent: which input it is about ('leg' is the whole leg, past the cap), and the words. */
export interface LegProblem {
  field: 'size' | 'price' | 'leg';
  text: string;
}

/** One draft leg as the core takes it, or what is wrong with it. */
function wireOne(l: DraftLeg): { leg: PayoffLeg } | { problem: LegProblem } {
  const q = l.quantity;
  if (!Number.isInteger(q) || q < MIN_QUANTITY || q > MAX_QUANTITY) return { problem: { field: 'size', text: QUANTITY_RANGE } };
  let price: number | null = null;
  if (l.priceText.trim() !== '') {
    const p = readPrice(l.priceText);
    if (!p.ok) return { problem: { field: 'price', text: p.problem } };
    price = p.value;
  }
  return { leg: { ticker: l.ticker, side: l.side, quantity: q, price } };
}

/** The draft legs that are sent, each with its leg as sent and in the draft's order, and the problems of the others (by key). */
function sendable(draft: readonly DraftLeg[]): { sent: { key: string; leg: PayoffLeg }[]; problems: Map<string, LegProblem> } {
  const sent: { key: string; leg: PayoffLeg }[] = [];
  const problems = new Map<string, LegProblem>();
  for (const l of draft) {
    const one = wireOne(l);
    if ('problem' in one) problems.set(l.key, one.problem);
    else if (sent.length >= MAX_PAYOFF_LEGS) problems.set(l.key, { field: 'leg', text: `At most ${MAX_PAYOFF_LEGS} legs.` });
    else sent.push({ key: l.key, leg: one.leg });
  }
  return { sent, problems };
}

/**
 * The legs to send, in the draft's order, and what is wrong with the ones that are left out (by key). A typed price is in cents, up to two
 * decimals, from 0.01 to 99.99; a leg whose size or price can't be read is not sent, and nor is one past the limit of 40. Because the order
 * is kept, the core's `refusedLeg` index maps back to a draft leg through this list (`payoffDisplay`).
 */
export function wireLegs(legs: readonly DraftLeg[]): { legs: PayoffLeg[]; problems: ReadonlyMap<string, LegProblem> } {
  const { sent, problems } = sendable(legs);
  return { legs: sent.map((s) => s.leg), problems };
}

// ---- Words -------------------------------------------------------------------------------------------------------------------

/** Whole cents of an amount in money units, rounded by magnitude (half away from zero). */
const wholeCents = (units: number): number => Math.round(Math.abs(units) / 10_000);

/** The tone of an amount by its sign once rounded to whole cents: "$0.00" is flat. */
export const toneOf = (units: number): Tone => (wholeCents(units) === 0 ? 'flat' : units > 0 ? 'up' : 'down');

/**
 * Money units as dollars to the cent, the one formatter for the panel: "$1,234.56"; `signed` adds "+" to a positive amount ("+$1,234.56").
 * A negative amount always has the minus sign ("−$0.42"); a zero never has a sign ("$0.00").
 */
export function moneyText(units: number, signed = false): string {
  if (!Number.isFinite(units)) return NONE;
  const cents = wholeCents(units);
  const text = `$${Math.floor(cents / 100).toLocaleString('en-US')}.${String(cents % 100).padStart(2, '0')}`;
  if (cents === 0) return text;
  return units < 0 ? `${MINUS}${text}` : signed ? `+${text}` : text;
}

/** A probability (0 to 1) as a percentage with one decimal: "62.0%", and "under 0.1%" or "over 99.9%" where one decimal would say 0 or 100. */
export const percent = (p: number | null): string => {
  if (p === null || !Number.isFinite(p)) return NONE;
  if (p > 0 && p < 0.0005) return 'under 0.1%';
  if (p >= 0.9995 && p < 1) return 'over 99.9%';
  return `${(p * 100).toFixed(1)}%`;
};

/** Lower-cases the first letter for the middle of a sentence, but keeps a proper name ("Kalshi"). */
const lowerFirst = (text: string): string => (text === '' || text.startsWith('Kalshi') ? text : text[0]!.toLowerCase() + text.slice(1));
const upperFirst = (text: string): string => (text === '' ? text : text[0]!.toUpperCase() + text.slice(1));

/** The preview's own words for reasons the value layer words for a market, or doesn't word at all (the owner's ladder values). */
const PAYOFF_PHRASES: Readonly<Record<string, string>> = {
  'not-enough-size': 'not enough size in the books for these legs',
  'out-of-order': "your values aren't in order for this ladder",
  'no-probability': 'there is no probability for an outcome',
};

/** A reason's phrase with a lower-case first letter, for the middle of a sentence ("Kalshi" keeps its capital). */
export function phrase(reason: string): string {
  return Object.hasOwn(PAYOFF_PHRASES, reason) ? PAYOFF_PHRASES[reason]! : lowerFirst(reasonPhrase(reason));
}

/** A value of the outcome line as shown: a negative one with the minus sign "−", as money is written. */
export function lineValueText(value: string): string {
  return value.startsWith('-') ? `−${value.slice(1)}` : value;
}

/** The words of a range of the outcome line from its ends (a null end is an open tail). */
export function rangeText(lower: PayoffRangeEnd | null, upper: PayoffRangeEnd | null): string {
  const lo = lower === null ? '' : lineValueText(lower.value);
  const hi = upper === null ? '' : lineValueText(upper.value);
  if (lower === null && upper === null) return 'any value';
  if (lower === null) return upper!.inclusive ? `${hi} or below` : `below ${hi}`;
  if (upper === null) return lower.inclusive ? `${lo} or above` : `above ${lo}`;
  if (lower.inclusive && upper.inclusive) return lower.value === upper.value ? `exactly ${lo}` : `${lo} up to ${hi}, both included`;
  if (!lower.inclusive && upper.inclusive) return `above ${lo}, up to and including ${hi}`;
  if (lower.inclusive) return `${lo} or above, below ${hi}`;
  return `above ${lo}, below ${hi}`;
}

/**
 * A range's short label for the risk graph: an open tail keeps `rangeText`'s words, a single value is just the value, any other range
 * is "lower–upper", or "lower to upper" when an end is negative ("−5 to −3" rather than "−5–−3").
 */
export function rangeShortText(lower: PayoffRangeEnd | null, upper: PayoffRangeEnd | null): string {
  if (lower === null || upper === null) return rangeText(lower, upper);
  const lo = lineValueText(lower.value);
  const hi = lineValueText(upper.value);
  if (lower.inclusive && upper.inclusive && lower.value === upper.value) return lo;
  return lower.value.startsWith('-') || upper.value.startsWith('-') ? `${lo} to ${hi}` : `${lo}–${hi}`;
}

/** Why a figure is withheld, for a summary line. */
const notShown = (reason: string): string => (reason === 'not-enough-size' ? 'Not shown: not enough bids to sell into' : `Not shown: ${phrase(reason)}`);

type OddsFigure = ValueFigure<{ pProfit: number; expected: number; sumTenths?: number | null; source?: 'fair' | 'reference'; adjusted?: boolean }>;

/** "Profit 62.0% · expected +$1.23", then what the view rests on, or why it is withheld. */
function oddsText(f: OddsFigure): string {
  if (f.kind === 'withheld') return `Not shown: ${phrase(f.reason)}`;
  const v = f.value;
  const parts = [`Profit ${percent(v.pProfit)}`, `expected ${moneyText(v.expected, true)}`];
  if (v.source === 'reference') parts.push(v.adjusted ? 'reference prices, smoothed where out of order' : 'reference prices');
  else if (v.adjusted) parts.push('smoothed where out of order');
  if (v.sumTenths !== undefined && v.sumTenths !== null && v.sumTenths !== 1000) parts.push(`your values sum to ${(v.sumTenths / 10).toFixed(1)}%`);
  return parts.join(' · ');
}

// ---- What the panel shows ----------------------------------------------------------------------------------------------------

/** What one draft leg's row says. Every field is null or false for a leg that isn't sent, and while the figures are being updated. */
export interface PayoffLegRow {
  key: string;
  /** The order's cost, unsigned, on the first sent leg of its order. */
  cost: string | null;
  /** True on a later sent leg of an order that combines several legs (the same market, side and price). */
  combined: boolean;
  /** "avg 41.28¢" on a live leg (no typed price) whose order was priced. */
  livePrice: string | null;
  /** The core's refusal as a sentence, on every sent leg of the refused order. */
  refused: string | null;
}

export interface PayoffDisplay {
  /** The one sentence on top when there are no figures, or null. */
  message: string | null;
  /** The view's kind is null for a lasting reason: the preview doesn't cover this event, and the panel hides the add row. */
  notSupported: boolean;
  /** The view isn't the one for the legs sent now: the figures are the last ones, to be shown dimmed. */
  updating: boolean;
  /** How many draft legs are left out of the figures, when some are and at least one is sent. */
  leftOut: string | null;
  /** The note about positions held in the event. */
  held: string | null;
  /** On a bracket event while the owner's probabilities file isn't read: the market's view uses the default method until it is. */
  ownerNote: string | null;
  summary: {
    cost: string;
    maxProfit: string;
    maxProfitTone: Tone;
    maxLoss: string;
    maxLossTone: Tone;
    closeNow: string;
    /** Null when close now is withheld. */
    closeNowTone: Tone | null;
    market: string;
    mine: string;
    interest: string | null;
  } | null;
  outcomes: { range: string; settle: string; tone: Tone; market: string; mine: string }[];
  /** The one "close now" row. */
  closeNow: { settle: string; tone: Tone } | null;
  /** One row per draft leg, in the draft's order. */
  legs: PayoffLegRow[];
}

const HELD_TEXT = 'You hold a position in this event; the preview leaves it out.';
/** Said while the owner's file isn't read: the market's view is then priced with the default method, not necessarily the owner's choice. */
export const OWNER_NOT_READ_TEXT = "Your probabilities haven't been read yet; the market's view uses the default method until they are.";
const HELD_UNKNOWN_TEXT = "Whether you hold anything in this event isn't known; anything you hold is left out of the preview.";

/** Reasons that won't change by themselves: the event can't be previewed. */
const LASTING_REASONS: ReadonlySet<string> = new Set(['not-mutually-exclusive', 'market-not-one-dollar', 'no-numeric-bounds', 'no-tail', 'grid', 'no-resolution', 'past-results']);

const sameLeg = (a: PayoffLeg, b: PayoffLeg): boolean => a.ticker === b.ticker && a.side === b.side && a.quantity === b.quantity && a.price === b.price;
const sameOrder = (a: PayoffLeg, b: PayoffLeg): boolean => a.ticker === b.ticker && a.side === b.side && a.price === b.price;

/** A refused leg's sentence, from the reason and the leg's form (a typed price, or the live book). */
function refusedText(reason: string, leg: PayoffLeg, view: PayoffView): string {
  const typed = leg.price !== null;
  if (reason === 'not-enough-size') return 'Not enough size in the book for this leg.';
  if (reason === 'input-invalid') {
    if (!view.markets.some((m) => m.ticker === leg.ticker)) return "This market isn't in the event any more.";
    return typed ? "That price isn't on this market's price steps." : "This leg can't be priced as given.";
  }
  if (reason === 'price-unusable') return typed ? "This market isn't trading, or its price steps aren't known right now." : "This market's book can't be used right now.";
  return `${upperFirst(phrase(reason))}.`;
}

/** The message on top for withheld figures. `refusedAt` is the refused leg's index when the view is current and it names one. */
function messageFor(view: PayoffView, reason: string, draft: readonly DraftLeg[], refusedAt: number | null): string {
  if (reason === 'event-not-found') return "Kalshi says this event isn't found.";
  if (view.kind === null) return `${LASTING_REASONS.has(reason) ? 'Not supported' : 'No figures right now'}: ${phrase(reason)}.`;
  if (reason === 'no-legs') {
    if (draft.length === 0) return 'Add a leg to see the payoff.';
    return `No leg can be priced yet: fix the marked ${draft.length === 1 ? 'leg' : 'legs'}.`;
  }
  if (reason === 'not-proven') return "No figures right now: the event's proof no longer covers its markets.";
  if (refusedAt !== null) return 'No figures until the marked leg is changed or removed.';
  return `No figures: ${phrase(reason)}.`;
}

/**
 * What the panel shows for a view. `draft` is the owner's legs and `now` what the panel sends for them now (`wireLegs(draft).legs`). The view
 * is current when its legs are the ones sent now; until then, figures that depend on the legs are the last ones (`updating`), and the rows
 * and the message say nothing. The view's `refusedLeg` indexes the sent legs, which are the draft's sendable legs in order, so it maps back
 * to draft rows.
 */
export function payoffDisplay(view: PayoffView | null, draft: readonly DraftLeg[], now: readonly PayoffLeg[]): PayoffDisplay {
  const { sent } = sendable(draft);
  const unsent = draft.length - sent.length;
  const leftOut =
    unsent > 0 && sent.length > 0 ? (unsent === 1 ? "1 leg is left out of these figures until it's fixed." : `${unsent} legs are left out of these figures until they're fixed.`) : null;
  /** One row per draft leg; `fill` says what a sent leg's row holds, from its index among the sent legs. */
  const rows = (fill: (index: number) => Partial<PayoffLegRow> | null): PayoffLegRow[] => {
    const at = new Map(sent.map((s, i) => [s.key, i]));
    return draft.map((l) => {
      const i = at.get(l.key);
      return { key: l.key, cost: null, combined: false, livePrice: null, refused: null, ...(i === undefined ? null : fill(i)) };
    });
  };
  if (view === null) {
    return { message: null, notSupported: false, updating: false, leftOut, held: null, ownerNote: null, summary: null, outcomes: [], closeNow: null, legs: rows(() => null) };
  }

  const current = view.legs.length === now.length && view.legs.every((l, i) => sameLeg(l, now[i]!));
  const f = view.figures;
  // A reason that doesn't depend on the legs shows whether or not the view is current.
  const independent = f.kind === 'withheld' && (f.reason === 'event-not-found' || view.kind === null);
  const updating = !current && !independent;
  const notSupported = view.kind === null && f.kind === 'withheld' && LASTING_REASONS.has(f.reason);
  const ownerNote = view.kind === 'bracket' && view.ownerState !== 'ready' ? OWNER_NOT_READ_TEXT : null;
  const base = { notSupported, updating, leftOut, ownerNote };

  if (f.kind === 'withheld') {
    const refusedAt = current && view.refusedLeg !== null && view.refusedLeg < view.legs.length ? view.refusedLeg : null;
    const refusedLeg = refusedAt === null ? null : view.legs[refusedAt]!;
    return {
      ...base,
      held: view.holdsAny === true ? HELD_TEXT : null,
      message: updating ? null : messageFor(view, f.reason, draft, refusedAt),
      summary: null,
      outcomes: [],
      closeNow: null,
      legs: rows((i) => {
        const mine = view.legs[i];
        return current && refusedLeg !== null && mine !== undefined && sameOrder(mine, refusedLeg) ? { refused: refusedText(f.reason, mine, view) } : null;
      }),
    };
  }

  const v = f.value;
  const close = v.closeNow;
  return {
    ...base,
    held: view.holdsAny === true ? HELD_TEXT : view.holdsAny === null ? HELD_UNKNOWN_TEXT : null,
    message: null,
    summary: {
      cost: moneyText(v.cost),
      maxProfit: moneyText(v.maxProfit, true),
      maxProfitTone: toneOf(v.maxProfit),
      maxLoss: moneyText(v.maxLoss, true),
      maxLossTone: toneOf(v.maxLoss),
      closeNow: close.kind === 'value' ? moneyText(close.value.pnl, true) : notShown(close.reason),
      closeNowTone: close.kind === 'value' ? toneOf(close.value.pnl) : null,
      market: oddsText(v.market),
      mine: oddsText(v.mine),
      interest: v.interest === null ? null : `Interest while held: about ${moneyText(v.interest.amount)} (up to ${v.interest.days} days at ${+(v.interest.rate * 100).toFixed(2)}% a year)`,
    },
    outcomes: v.outcomes.map((o) => ({ range: rangeText(o.lower, o.upper), settle: moneyText(o.settle, true), tone: toneOf(o.settle), market: percent(o.market), mine: percent(o.mine) })),
    closeNow: close.kind === 'value' ? { settle: moneyText(close.value.pnl, true), tone: toneOf(close.value.pnl) } : null,
    legs: rows((i) => {
      if (!current) return null;
      const mine = view.legs[i];
      if (mine === undefined) return null;
      const order = v.orders.find((o) => o.ticker === mine.ticker && o.side === mine.side && o.typedPrice === mine.price);
      if (order === undefined) return null;
      const first = view.legs.findIndex((l) => sameOrder(l, mine)) === i;
      const avg = order.quantity > 0 ? +(order.price / order.quantity / 100).toFixed(2) : null;
      return { cost: first ? moneyText(order.cost) : null, combined: !first, livePrice: mine.price === null && avg !== null ? `avg ${avg}¢` : null };
    }),
  };
}
