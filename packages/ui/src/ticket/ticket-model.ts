/**
 * The minimal ticket's pure model (KaDesk's decision 47, part ticket-ii; a guarded path: the order ticket and its summary).
 *
 * The window computes no money. It turns what the owner typed into the five fields of an intent, and it formats what the core
 * computed (the preview, the state and the results) into plain words. Units: a side's price in $0.0001 (1 to 9999), counts in
 * 0.01 contracts, money in $0.000001. Every phrase here is fixed text: never a ticker, a price, an ID or a key.
 */
import { TICKET_MAX_COUNT, TICKET_MAX_PRICE, TICKET_MIN_COUNT } from '@improvedbroccoli/protocol';
import type {
  TicketCancelResult,
  TicketCloseResult,
  TicketIntent,
  TicketPayoff,
  TicketPlaceResult,
  TicketPreview,
  TicketPutBackResult,
  TicketState,
  TicketTakeResult,
} from '@improvedbroccoli/protocol';
import type { TicketFill } from './ticket-fill';

export interface TicketForm {
  side: 'yes' | 'no';
  action: 'buy' | 'sell';
  /** The price as typed, in cents (for example "25" or "25.5"). */
  priceText: string;
  /** Whole contracts as typed. */
  countText: string;
  /** The owner has edited the price (or sent, or filled the form from the ladder or the grid): it no longer follows the book. Reset when the market, side or action changes. */
  priceEdited: boolean;
}

export const INITIAL_FORM: TicketForm = { side: 'yes', action: 'buy', priceText: '', countText: '1', priceEdited: false };

const MINUS = '−';
/** One whole contract, in 0.01-contract units. */
const ONE_CONTRACT = 100;

// ---- the price that follows the book ----------------------------------------------------------------------------------

const validPrice = (p: number | null): p is number => p !== null && Number.isInteger(p) && p >= 1 && p <= TICKET_MAX_PRICE;

/**
 * The best price on the order's own side ($0.0001 units of the order's side), from the live quote's best YES bid and ask (null for an
 * empty side): a YES buy follows the YES bid, a YES sell the YES ask, a NO buy the NO bid (100% less the YES ask), a NO sell the NO ask
 * (100% less the YES bid). Null when that side is empty or its price can't be an order's price.
 */
export function followedPrice(side: 'yes' | 'no', action: 'buy' | 'sell', yesBid: number | null, yesAsk: number | null): number | null {
  let p: number | null;
  if (side === 'yes') p = action === 'buy' ? yesBid : yesAsk;
  else if (action === 'buy') p = yesAsk === null ? null : TICKET_MAX_PRICE + 1 - yesAsk;
  else p = yesBid === null ? null : TICKET_MAX_PRICE + 1 - yesBid;
  return validPrice(p) ? p : null;
}

/**
 * The take's price ($0.0001 units of the order's side): the best price on the OPPOSITE side of the book, so the order fills at once. A YES buy takes the
 * YES ask, a YES sell the YES bid, a NO buy the NO ask (100% less the YES bid), a NO sell the NO bid (100% less the YES ask). Null when that side is
 * empty or its price can't be an order's price. Never the price field's text: that is Send's.
 */
export function takePrice(side: 'yes' | 'no', action: 'buy' | 'sell', yesBid: number | null, yesAsk: number | null): number | null {
  let p: number | null;
  if (side === 'yes') p = action === 'buy' ? yesAsk : yesBid;
  else if (action === 'buy') p = yesBid === null ? null : TICKET_MAX_PRICE + 1 - yesBid;
  else p = yesAsk === null ? null : TICKET_MAX_PRICE + 1 - yesAsk;
  return validPrice(p) ? p : null;
}

/** A price in cents as typed, without the sign: 2500 → "25", 2550 → "25.5", 2555 → "25.55". */
function centsPlain(units: number): string {
  const whole = Math.floor(units / 100);
  const frac = units % 100;
  if (frac === 0) return String(whole);
  return `${whole}.${String(frac).padStart(2, '0').replace(/0$/, '')}`;
}

/** The form with its price following the book (only while `priceEdited` is false; a null followed price leaves it as it is). */
export function withFollowedPrice(form: TicketForm, yesBid: number | null, yesAsk: number | null): TicketForm {
  if (form.priceEdited) return form;
  const p = followedPrice(form.side, form.action, yesBid, yesAsk);
  if (p === null) return form;
  const text = centsPlain(p);
  return text === form.priceText ? form : { ...form, priceText: text };
}

/**
 * The panel's follow as a functional state update: it runs on the latest form, after any edit queued before it, so a keystroke or a
 * side, action or count change queued next to the follow is never overwritten by the render's stale form.
 */
export function followUpdate(yesBid: number | null, yesAsk: number | null): (latest: TicketForm) => TicketForm {
  return (latest) => withFollowedPrice(latest, yesBid, yesAsk);
}

// ---- a fill from the ladder or the event grid ------------------------------------------------------------------------------

/**
 * The form a click on a price in the ladder or the event grid asks for (`ticket-fill.ts`): the fill's side, Buy, and the fill's price
 * in cents as the form keeps it, marked edited so it rests where it was clicked and does not follow the book; the count is left as it is
 * (a fresh form's is `INITIAL_FORM`'s). A fill that is not YES or NO with an order's price (1 to 9999) leaves the form as it is.
 */
export function withFill(form: TicketForm, fill: Pick<TicketFill, 'side' | 'price'>): TicketForm {
  if ((fill.side !== 'yes' && fill.side !== 'no') || !validPrice(fill.price)) return form;
  return { ...form, side: fill.side, action: 'buy', priceText: centsPlain(fill.price), priceEdited: true };
}

/** The fill as a functional state update, applied to the latest form (as `followUpdate`), so the count typed just before is kept. */
export function fillUpdate(fill: Pick<TicketFill, 'side' | 'price'>): (latest: TicketForm) => TicketForm {
  return (latest) => withFill(latest, fill);
}

// ---- the intent -----------------------------------------------------------------------------------------------------------

export type IntentCheck = { ok: true; intent: TicketIntent } | { ok: false; problem: string };

const PRICE_PROBLEM = 'Price: type cents, from 0.01 to 99.99, with at most two decimals.';
const COUNT_PROBLEM = 'Contracts: type a whole number from 1 to 10,000.';

/**
 * The count as typed, in 0.01-contract units: a whole number of contracts, 1 to 10,000, with spaces around it trimmed ("2" → 200). Null for
 * anything else (0, a fraction, a sign, junk, more than 10,000): the count `intentOf` puts in an intent, and null where it refuses the count.
 */
export function countOf(text: string): number | null {
  if (typeof text !== 'string') return null;
  const countText = text.trim();
  if (!/^\d{1,6}$/.test(countText)) return null;
  const count = Number(countText) * ONE_CONTRACT;
  if (count < TICKET_MIN_COUNT || count > TICKET_MAX_COUNT) return null;
  return count;
}

/**
 * The intent the form asks for, or why it can't be sent: the price a number of cents with at most two decimals, 0.01 to 99.99, on whole
 * $0.0001; the count a whole number of contracts, 1 to 10,000. Whole-number arithmetic only, so no price drifts.
 */
export function intentOf(ticker: string, form: TicketForm): IntentCheck {
  if (typeof ticker !== 'string' || ticker === '') return { ok: false, problem: 'Pick a market first.' };
  const priceMatch = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(form.priceText.trim());
  if (priceMatch === null) return { ok: false, problem: PRICE_PROBLEM };
  const price = Number(priceMatch[1]) * 100 + Number((priceMatch[2] ?? '').padEnd(2, '0'));
  if (price < 1 || price > TICKET_MAX_PRICE) return { ok: false, problem: PRICE_PROBLEM };
  const count = countOf(form.countText);
  if (count === null) return { ok: false, problem: COUNT_PROBLEM };
  return { ok: true, intent: { ticker, side: form.side, action: form.action, price, count } };
}

/** Why a take can't be offered when the book has no price on the side it takes from. */
export const NOTHING_TO_TAKE = 'Nothing to take on the other side.';

/**
 * The intent of a take: the form's side, action and count, at `takePrice` (the best opposite price). The price field's text is ignored. Nothing to take
 * on the other side, or a count that can't be sent, is `ok: false` with the reason.
 */
export function takeIntentOf(ticker: string, form: TicketForm, yesBid: number | null, yesAsk: number | null): IntentCheck {
  const price = takePrice(form.side, form.action, yesBid, yesAsk);
  if (price === null) return typeof ticker !== 'string' || ticker === '' ? { ok: false, problem: 'Pick a market first.' } : { ok: false, problem: NOTHING_TO_TAKE };
  return intentOf(ticker, { ...form, priceText: centsPlain(price) });
}

// ---- formatting ---------------------------------------------------------------------------------------------------------

/** $0.0001 units as cents: 2500 → "25¢", 2550 → "25.5¢", 2555 → "25.55¢". */
export function centsText(units: number): string {
  if (!Number.isSafeInteger(units) || units < 0) return 'unknown';
  return `${centsPlain(units)}¢`;
}

/** Floors toward minus infinity and keeps the remainder positive, with whole numbers only. */
function splitMicros(micros: number): { floor: number; rem: number } {
  const rem = ((micros % 10_000) + 10_000) % 10_000;
  return { floor: (micros - rem) / 10_000, rem };
}

function groupThousands(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function dollarsOfCents(cents: number): string {
  const abs = Math.abs(cents);
  const text = `$${groupThousands(Math.floor(abs / 100))}.${String(abs % 100).padStart(2, '0')}`;
  return cents < 0 ? `${MINUS}${text}` : text;
}

/** $0.000001 units as dollars to the cent, rounded up (costs, fees and losses): 250_001 → "$0.26". */
export function dollarsUp(micros: number): string {
  if (!Number.isSafeInteger(micros)) return 'unknown';
  const { floor, rem } = splitMicros(micros);
  return dollarsOfCents(rem > 0 ? floor + 1 : floor);
}

/** $0.000001 units as dollars to the cent, rounded down (gains): 259_999 → "$0.25". */
export function dollarsDown(micros: number): string {
  if (!Number.isSafeInteger(micros)) return 'unknown';
  return dollarsOfCents(splitMicros(micros).floor);
}

/** 0.01-contract units: 100 → "1", 150 → "1.5", 101 → "1.01". */
export function contractsText(count: number): string {
  if (!Number.isSafeInteger(count) || count < 0) return 'unknown';
  return centsPlain(count);
}

/** A Unix ms time as the PC's local "HH:MM" (the lift's end, KaDesk's decision 59). Null for anything that is not a time. */
export function clockText(ms: unknown): string | null {
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms <= 0) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * The lift's end as the owner reads it at `nowMs`: "HH:MM" local time, with " tomorrow" when the end falls on a later local date than today's.
 * A lift lasts 24 hours, so without the word the time of day alone would read as already past. The band and the ticket's day line share this. Null for a non-time.
 */
export function clockUntilText(ms: unknown, nowMs: number = Date.now()): string | null {
  const clock = clockText(ms);
  if (clock === null) return null;
  const end = new Date(ms as number);
  const now = new Date(nowMs);
  if (Number.isNaN(now.getTime())) return clock;
  const endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return endDay > today ? `${clock} tomorrow` : clock;
}

const contractsPhrase = (count: number): string => `${contractsText(count)} ${count === ONE_CONTRACT ? 'contract' : 'contracts'}`;

const orderWords = (side: 'yes' | 'no', action: 'buy' | 'sell'): string => `${action === 'buy' ? 'Buy' : 'Sell'} ${side === 'yes' ? 'YES' : 'NO'}`;

// ---- reasons and their words --------------------------------------------------------------------------------------------

/** Fixed words for each code the owner can meet. Anything not here shows its code in a fixed frame (`reasonText`). */
const REASONS: Readonly<Record<string, string>> = {
  // the gateway's refusals
  malformed: 'the order is not in a form improvedbroccoli accepts',
  simulated: 'improvedbroccoli is running against the simulated Kalshi',
  'production-off': 'production orders are switched off',
  'cancels-only': 'improvedbroccoli uses its trading key only to cancel: the key’s saved access isn’t what improvedbroccoli set up (set up the keys again); the order wasn’t sent',
  // Neutral: it also follows a subaccount main sent that isn't one, or comes before main's first keys (KaDesk's decision 57).
  'no-subaccount': 'improvedbroccoli has no account to trade in: restart improvedbroccoli, and if it stays, set up the keys again',
  'caps-restored': 'the caps came back on while the order was being checked; check it and send it again',
  latched: 'improvedbroccoli is latched: re-arm after review',
  locked: 'trading is locked: unlock it first',
  'error-alarm': 'improvedbroccoli’s error alarm is on',
  'no-order-group': 'improvedbroccoli has no order group for this market’s exchange shard (it keeps them on shards 0, 2 and 3, and the market must say which shard it is on)',
  'group-tripped': 'the order group has tripped',
  'status-unreadable': 'improvedbroccoli cannot read the exchange status',
  'exchange-paused': 'the exchange is paused',
  'trading-paused': 'trading is paused',
  'clock-unknown': 'improvedbroccoli does not know how far its clock is from Kalshi’s',
  'clock-off': 'this PC’s clock is too far from Kalshi’s',
  'private-feed-down': 'the feed of improvedbroccoli’s own orders and fills is down',
  'private-feed-stale': 'the feed of improvedbroccoli’s own orders and fills has gone quiet',
  'book-not-watched': 'this market’s book is not being watched',
  'book-not-live': 'this market’s book is not live',
  'book-stale': 'this market’s book has not been heard from lately',
  'market-unreadable': 'improvedbroccoli cannot read this market',
  'market-not-active': 'this market is not active',
  'off-grid': 'the price is not on this market’s price grid',
  'per-order-cap': 'the order is over the per-order cap (1 contract; 100 while the caps are lifted)',
  'orders-not-checked': 'improvedbroccoli has not yet checked its open orders',
  'positions-unreadable': 'improvedbroccoli cannot read the positions',
  'orders-unreadable': 'improvedbroccoli cannot read the open orders',
  'positions-behind': 'Kalshi’s positions have not caught up with the latest fills',
  'portfolio-stale': 'Kalshi’s portfolio is out of date',
  'netting-new-event': 'a new event cannot be opened while netting is on',
  'not-a-close': 'only orders that close a position are allowed now',
  'never-flip': 'the order would turn the position over to the other side',
  'market-cap': 'the order is over the cap for this market',
  'event-cap': 'the order is over the cap for this event',
  'open-orders-cap': 'there are too many open orders',
  unpriced: 'improvedbroccoli cannot price the fee for this market',
  'daily-cap': 'the order is over today’s cost cap',
  // A take's or a Close's price was more than 3 ticks through the best opposite price when the gateway read the book (fluffyfiesta's decision 26 point 3).
  slippage: 'the price moved more than 3 ticks before the order went; the order wasn’t sent',
  'nothing-to-fill': 'there is nothing to fill',
  identical: 'the same order was just placed',
  // Check 13 refuses a crossing order only while post-only is on (fluffyfiesta's decision 28 point 4): the toggle is the way out.
  'would-cross': 'the order would fill at once and post-only is on. Turn post-only off or change the price',
  'not-crossing': 'the price is no longer the best price on the book, so nothing would fill. Nothing was sent. Look at the new price and press Take again',
  // Moving cash to the market's exchange shard before an order (the shard-funding step)
  'funding-off': 'improvedbroccoli can’t move cash to this market’s exchange shard right now (its key can’t move cash, moves are stopped, or its funding journal was damaged today); the order wasn’t sent; move cash by hand on Kalshi’s site',
  'funding-paused': 'Kalshi says cash moves are paused for this market’s exchange shard (or improvedbroccoli couldn’t read that); the order wasn’t sent',
  'funding-unreadable': 'improvedbroccoli couldn’t read the cash on this market’s exchange shard; the order wasn’t sent',
  'funding-limit': 'this order needs more cash moved than improvedbroccoli may move today ($100) or than its shards can spare; move cash by hand on Kalshi’s site',
  'funding-source': 'improvedbroccoli’s other exchange shards don’t hold enough free cash (above their floors and what their orders hold) to fund this order’s shard; the order wasn’t sent; move cash by hand on Kalshi’s site',
  'funding-refused': 'Kalshi refused moving cash to this market’s exchange shard; the order wasn’t sent',
  'funding-timeout': 'moving cash to this market’s exchange shard is taking too long; the order wasn’t sent. The move may still complete',
  'funding-unknown': 'improvedbroccoli couldn’t tell whether the cash move went through; it’s being looked up, and the order wasn’t sent',
  'funding-short': 'this market’s exchange shard doesn’t show enough cash for the order (a cash move may have just finished); the order wasn’t sent',
  // Kalshi's own cash answers (Kenning's decision 40)
  insufficient_balance: 'Kalshi says the cash on this market’s exchange shard doesn’t cover the order (improvedbroccoli moves cash itself when its key can, or move cash by hand on Kalshi’s site)',
  insufficient_shard_balance: 'Kalshi says there is no cash on this market’s exchange shard (improvedbroccoli moves cash itself when its key can, or move cash by hand on Kalshi’s site)',
  'store-failed': 'improvedbroccoli could not read or write its records',
  stopped: 'improvedbroccoli is stopping',
  // the preview's reasons
  'no-live-book': 'there is no live book for this market, or none heard from in the last 30 seconds',
  'over-per-order-cap': 'the order is over the per-order cap (1 contract; 100 while the caps are lifted)',
  'bad-order': 'the order cannot be worked out',
  'day-unreadable': 'improvedbroccoli cannot read today’s cost',
  failed: 'the preview failed',
  // the Close's reasons
  busy: 'improvedbroccoli is busy with another close',
  'in-flight': 'an order is still on its way',
  'cancels-not-confirmed': 'Kalshi did not confirm the cancels of the orders in the way',
  'no-price': 'there is no price to close at',
  'not-active': 'this market is not active',
  unreadable: 'improvedbroccoli cannot read what it needs to close safely',
  // the cancel's reasons
  'no-such-order': 'improvedbroccoli has no such order',
  'not-accepted': 'Kalshi has not accepted the order yet',
  ended: 'the order has already ended',
  // the window's own
  'not-available': 'the ticket is not available yet',
  'busy-previews': 'too many previews at once',
  'busy-orders': 'too many ticket requests at once: try again shortly',
  invalid: 'the request was not valid',
  'not-sent': 'the request was not sent: nothing reached Kalshi',
  'no-answer': 'no answer arrived: it may have gone',
  unknown: 'the outcome is not known',
};

/** A code the window can show inside its fixed frame: lower-case words only, so no ticker, price, ID or key can ride along. */
const SHOWABLE_CODE = /^[a-z][a-z_-]{0,39}$/;

/** Plain words for the results and the gateway's refusal codes. A code not known here shows itself in a fixed frame: "refused (code)". */
export function reasonText(code: string): string {
  if (typeof code === 'string' && Object.hasOwn(REASONS, code)) return REASONS[code] as string;
  if (typeof code === 'string' && SHOWABLE_CODE.test(code)) return `refused (${code})`;
  return 'refused (unrecognised reason)';
}

const sentence = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}.`;

const PAYOFF_REASONS: Readonly<Record<string, string>> = {
  'not-one-dollar': 'this market does not pay $1 a contract',
  'payout-unknown': 'improvedbroccoli cannot tell what this market pays',
};

/** A payoff the window recognises: an object whose kind is 'value' or 'withheld'. Anything else is "could not be read" (Send off). */
const payoffReadable = (payoff: unknown): payoff is TicketPayoff =>
  typeof payoff === 'object' && payoff !== null && ((payoff as { kind?: unknown }).kind === 'value' || (payoff as { kind?: unknown }).kind === 'withheld');

function payoffLine(payoff: TicketPayoff | undefined): string {
  if (!payoffReadable(payoff)) return 'Payout, profit and loss could not be read';
  if (payoff.kind === 'value') {
    return `As an order that opens a position: pays ${dollarsDown(payoff.payout)} if right, profit if right ${dollarsDown(payoff.profitIfRight)}, most you can lose ${dollarsUp(payoff.maxLoss)}`;
  }
  const why = Object.hasOwn(PAYOFF_REASONS, payoff.reason) ? (PAYOFF_REASONS[payoff.reason] as string) : 'the reason is not known to this window';
  return `Payout, profit and loss are withheld: ${why}`;
}

// ---- the summary ------------------------------------------------------------------------------------------------------------

export interface SummaryView {
  /**
   * Plain lines, in order: the contracts and the dollar cost (always both), the maximum fee, the day's cost before → after of the cap, the payoff
   * (labelled as for an order that opens a position) or why it is withheld, and, for a crossing order with post-only off, that it would fill at once
   * (`FILLS_AT_ONCE`). A resting order has no price band (fluffyfiesta's decision 15, cut 3), and one with post-only off fills at up to its own limit (fluffyfiesta's decision 28 point 4).
   */
  lines: string[];
  /** Warnings shown above Send: the caps' lift for an order over 1 contract, would cross with post-only on (it would be refused: turn post-only off or change the price), over the day's cap, figures that can't be read, the preview unavailable (why), the preview being worked out. */
  warnings: string[];
  /** Send is allowed only when the intent is good, the preview is for this very intent, ok, readable as crossing or not, not crossing while post-only is on, not over the cap, and every figure readable. */
  canSend: boolean;
}

/** The summary's line for a crossing order with post-only off: a line, not a warning, and Send stays on (fluffyfiesta's decision 28 point 4). */
export const FILLS_AT_ONCE = 'This order would fill at once, all or part, at your price or better, paying the taker’s fee; any part not filled rests at your price.';
/** The summary's warning for a crossing order with post-only on: the core would refuse it (`would-cross`), so Send is off. */
export const CROSSES_POST_ONLY = 'This order would fill at once, and post-only is on, so it would be refused. Turn post-only off or change the price.';

const sameIntent = (a: TicketIntent, b: TicketIntent): boolean =>
  a.ticker === b.ticker && a.side === b.side && a.action === b.action && a.price === b.price && a.count === b.count;

const WORKING = 'Working out the cost…';

/**
 * The ticket's summary and whether Send is on, for the intent, the core's preview of that very intent, and the post-only toggle (fluffyfiesta's decision 15, cut 4).
 * Only an explicit `false` turns post-only off: absent or anything else reads as on, so a crossing order then keeps Send off.
 */
export function summaryView(check: IntentCheck, preview: { intent: TicketIntent; preview: TicketPreview } | undefined, postOnly: boolean = true): SummaryView {
  const postOnlyOn = postOnly !== false;
  if (!check.ok) return { lines: [], warnings: [check.problem], canSend: false };
  // A preview for another intent is never shown: its figures are for an order that is not the one on the ticket.
  if (preview === undefined || !sameIntent(preview.intent, check.intent)) return { lines: [], warnings: [WORKING], canSend: false };
  const p = preview.preview;
  if (p.kind !== 'ok') {
    // A preview sends nothing, so "it may have gone" would be wrong for a preview with no answer.
    const why = p.reason === 'no-answer' ? 'the core did not answer' : reasonText(p.reason);
    return { lines: [], warnings: [`No cost can be shown: ${why}.`], canSend: false };
  }
  const i = check.intent;
  // The caps' lift, as the core says it (KaDesk's decision 59): only a readable end counts; anything else shows the cap, as when the caps hold.
  const liftEnds = p.capsLiftedUntil === undefined ? null : clockUntilText(p.capsLiftedUntil);
  const lines = [
    `${orderWords(i.side, i.action)}: ${contractsPhrase(i.count)} at ${centsText(i.price)}`,
    `Cost: up to ${dollarsUp(p.maxCost)} for ${contractsPhrase(i.count)}`,
    `Fee: up to ${dollarsUp(p.maxFee)}`,
    liftEnds === null
      ? `Today’s cost: ${dollarsUp(p.dayCostBefore)} → ${dollarsUp(p.dayCostAfter)} (cap ${dollarsDown(p.dayCap)})`
      : `Today’s cost: ${dollarsUp(p.dayCostBefore)} → ${dollarsUp(p.dayCostAfter)} (caps lifted until ${liftEnds})`,
    payoffLine(p.payoff),
  ];
  const crosses = p.wouldCross === true;
  if (crosses && !postOnlyOn) lines.push(FILLS_AT_ONCE);
  const warnings: string[] = [];
  // Said whenever the order is bigger than the per-order cap allows when the caps hold, so a large order is never a surprise (the lifted per-order cap is 100 contracts, KaDesk's decision 61).
  if (liftEnds !== null && i.count > ONE_CONTRACT) {
    warnings.push(
      `The caps are lifted until ${liftEnds}, so more than 1 contract is allowed: one order is at most 100 contracts while the caps are lifted, and the day’s, market, event and open-orders caps do not apply. Never-flip still applies, and if the lift ends first the order is refused.`,
    );
  }
  if (crosses && postOnlyOn) warnings.push(CROSSES_POST_ONLY);
  if (p.overCap) warnings.push('This order is over today’s cost cap and would be refused.');
  const figures = [p.maxCost, p.maxFee, p.dayCostBefore, p.dayCostAfter, p.dayCap];
  const payoff: unknown = p.payoff;
  const payoffOk = payoffReadable(payoff);
  if (payoffReadable(payoff) && payoff.kind === 'value') figures.push(payoff.payout, payoff.profitIfRight, payoff.maxLoss);
  const readable = payoffOk && figures.every((n) => Number.isSafeInteger(n));
  const crossKnown = typeof p.wouldCross === 'boolean';
  // Whether the order crosses is read like a figure: unread, Send is off whatever the toggle says.
  if (!readable || !crossKnown) warnings.push('Some of the figures could not be read, so Send is off.');
  return { lines, warnings, canSend: readable && crossKnown && (!p.wouldCross || !postOnlyOn) && p.overCap === false };
}

// ---- the take's summary ---------------------------------------------------------------------------------------------------

export interface TakeView {
  /**
   * The button's words: what the take will do, at the price the window shows and the core's slippage limit ("Take: buy YES at 50¢, at most 53¢";
   * a sell's is "at least"); without the limit ("Take: buy YES at 50¢") while there is none to show; plain "Take" when there is no intent.
   */
  label: string;
  /** What the take summary under the button shows before the one press: the side, count and the limit it pays at most (or gets at least), the core's cost and fee (priced at the limit), the day's cost, the payoff. */
  lines: string[];
  /** Why Take is off, in words; empty while the preview is being worked out and when Take is on. */
  warnings: string[];
  /** Take is allowed only when the intent is good, the preview is for this very intent, ok, with a readable slippage limit, crossing (a take must reach the best price), not over the cap, and every figure readable. */
  canTake: boolean;
  /** The core's slippage limit from the preview, on the order's own side ($0.0001 units): what a fill is at or better than. Null while there is none to show. */
  limit: number | null;
}

const OFF: Omit<TakeView, 'warnings'> = { label: 'Take', lines: [], canTake: false, limit: null };

const priceUnits = (n: unknown): n is number => typeof n === 'number' && validPrice(n);

/**
 * The take's slippage limit from the core's preview (`TicketSlippage`, fluffyfiesta's decision 26 point 3): its price on the order's own side, or why Take is off.
 * The window trusts the core's limit and works out no price of its own. Anything unrecognised is off.
 */
function takeLimitOf(slippage: unknown): { price: number } | { warning: string } {
  if (typeof slippage === 'object' && slippage !== null) {
    const s = slippage as Record<string, unknown>;
    const price = s.price;
    if (s.kind === 'limit' && priceUnits(price)) return { price };
    if (s.kind === 'nothing-to-fill') return { warning: 'The other side of the book is empty: there is nothing to fill, so Take is off.' };
    if (s.kind === 'unreadable') return { warning: 'improvedbroccoli can’t judge the take’s price now (the market’s price grid or book can’t be read), so Take is off.' };
  }
  return { warning: 'The take’s price limit could not be read, so Take is off.' };
}

/**
 * The take's button and summary, from the take's intent check and the core's take preview for that very intent (the window reads `wouldCross`
 * the other way round for a take: a take that does not cross would fill nothing, so it is off, with a short warning). The window works out no money:
 * the limit, the cost and the fee are the core's.
 */
export function takeView(check: IntentCheck, preview: { intent: TicketIntent; preview: TicketPreview } | undefined): TakeView {
  if (!check.ok) return { ...OFF, warnings: check.problem === NOTHING_TO_TAKE ? [NOTHING_TO_TAKE] : [] };
  const i = check.intent;
  const head = `Take: ${i.action === 'buy' ? 'buy' : 'sell'} ${i.side === 'yes' ? 'YES' : 'NO'} at ${centsText(i.price)}`;
  const off = (warnings: string[]): TakeView => ({ label: head, lines: [], warnings, canTake: false, limit: null });
  // A preview for another intent is never shown: its figures are for an order that is not the one on the button.
  if (preview === undefined || !sameIntent(preview.intent, i)) return off([WORKING]);
  const p = preview.preview;
  if (p.kind !== 'ok') return off([`No cost can be shown: ${p.reason === 'no-answer' ? 'the core did not answer' : reasonText(p.reason)}.`]);
  const limit = takeLimitOf(p.slippage);
  if (!('price' in limit)) return off([limit.warning]);
  const buy = i.action === 'buy';
  const limitText = centsText(limit.price);
  const label = `${head}, ${buy ? 'at most' : 'at least'} ${limitText}`;
  const liftEnds = p.capsLiftedUntil === undefined ? null : clockUntilText(p.capsLiftedUntil);
  const lines = [
    `Take: ${orderWords(i.side, i.action)}, ${contractsPhrase(i.count)}, ${buy ? 'paying at most' : 'getting at least'} ${limitText} a contract`,
    `Cost: up to ${dollarsUp(p.maxCost)} for ${contractsPhrase(i.count)}`,
    `Fee: up to ${dollarsUp(p.maxFee)}`,
    liftEnds === null
      ? `Today’s cost: ${dollarsUp(p.dayCostBefore)} → ${dollarsUp(p.dayCostAfter)} (cap ${dollarsDown(p.dayCap)})`
      : `Today’s cost: ${dollarsUp(p.dayCostBefore)} → ${dollarsUp(p.dayCostAfter)} (caps lifted until ${liftEnds})`,
    payoffLine(p.payoff),
    'Fills now or not at all. Nothing is left resting.',
  ];
  const warnings: string[] = [];
  // The short passive form beside a disabled Take; the refused result keeps the long "Nothing was sent" words.
  if (p.wouldCross !== true) warnings.push('The price is no longer the best on the book, so Take is off.');
  if (p.overCap) warnings.push('This take is over today’s cost cap and would be refused.');
  const figures = [p.maxCost, p.maxFee, p.dayCostBefore, p.dayCostAfter, p.dayCap];
  const payoff: unknown = p.payoff;
  if (payoffReadable(payoff) && payoff.kind === 'value') figures.push(payoff.payout, payoff.profitIfRight, payoff.maxLoss);
  const readable = payoffReadable(payoff) && figures.every((n) => Number.isSafeInteger(n));
  if (!readable) warnings.push('Some of the figures could not be read, so Take is off.');
  return { label, lines, warnings, canTake: readable && p.wouldCross === true && p.overCap === false, limit: limit.price };
}

// ---- the market's state -------------------------------------------------------------------------------------------------------

export interface StateView {
  /** "+1 YES", "1 NO (−1)", "flat", or "position unknown". */
  position: string;
  /** Close is offered for a held position of at least one whole contract (the core closes the whole contracts and says what is left). */
  canClose: boolean;
  /** Why Close is not offered, or only closes part, when a position is held with a fraction of a contract; else null. */
  closeNote: string | null;
  /** False before the first state arrives: the panel then says the orders are not known yet, never "no orders". */
  ordersKnown: boolean;
  orders: { key: string; text: string }[]; // "Buy YES 1 @ 25¢ · resting", in the order given
  /** The open orders placed elsewhere (read-only), one text each, in the order given: "Buy YES 1 @ 25¢ · resting". */
  elsewhere: string[];
  /** "and 3 more placed elsewhere" when more rest than are listed; "2 orders placed elsewhere also rest here" when `others` > 0 and none is listed; else null. */
  elsewhereMore: string | null;
  /** How many cancelled closing orders can be put back (0 for none). */
  offered: number;
}

const ORDER_STATE = /^[a-z][a-z _-]{0,29}$/;

/**
 * The order's own text, with the other side's reading for a sell, which Kalshi's book shows as a bid on the other side:
 * "Sell YES 1 @ 60¢ (same as buy NO @ 40¢)". Null for an entry that is not a whole order (it is skipped, never thrown on).
 */
function orderText(o: unknown): string | null {
  if (typeof o !== 'object' || o === null) return null;
  const e = o as Record<string, unknown>;
  if (e.side !== 'yes' && e.side !== 'no') return null;
  if (e.action !== 'buy' && e.action !== 'sell') return null;
  const { price, count } = e;
  if (typeof price !== 'number' || !Number.isSafeInteger(price) || price < 1 || price > TICKET_MAX_PRICE) return null;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
  const other =
    e.action === 'sell' ? ` (same as buy ${e.side === 'yes' ? 'NO' : 'YES'} @ ${centsText(TICKET_MAX_PRICE + 1 - price)})` : '';
  const state = typeof e.state === 'string' && ORDER_STATE.test(e.state) ? e.state : 'open';
  return `${orderWords(e.side, e.action)} ${contractsText(count)} @ ${centsText(price)}${other} · ${state}`;
}

/** improvedbroccoli's own order: its text, and its key (an entry with no key can't be cancelled, so it is skipped). */
function orderRow(o: unknown): { key: string; text: string } | null {
  const text = orderText(o);
  if (text === null) return null;
  const key = (o as Record<string, unknown>).orderKey;
  return typeof key === 'string' && key !== '' ? { key, text } : null;
}

export function stateView(state: TicketState | undefined): StateView {
  if (typeof state !== 'object' || state === null) {
    return { position: 'position unknown', canClose: false, closeNote: null, ordersKnown: false, orders: [], elsewhere: [], elsewhereMore: null, offered: 0 };
  }
  const pos = state.position;
  let position: string;
  let canClose = false;
  let closeNote: string | null = null;
  if (typeof pos !== 'number' || !Number.isSafeInteger(pos)) position = 'position unknown';
  else if (pos === 0) position = 'flat';
  else {
    const abs = Math.abs(pos);
    position = pos > 0 ? `+${contractsText(abs)} YES` : `${contractsText(abs)} NO (${MINUS}${contractsText(abs)})`;
    canClose = abs >= ONE_CONTRACT;
    if (abs < ONE_CONTRACT) closeNote = 'only a fraction of a contract is held: close it on Kalshi’s site';
    else if (abs % ONE_CONTRACT !== 0) {
      closeNote = `a fraction of a contract is held: the Close closes the whole contracts (${Math.floor(abs / ONE_CONTRACT)}); the fraction is closed on Kalshi’s site`;
    }
  }
  const orders: { key: string; text: string }[] = [];
  if (Array.isArray(state.orders)) {
    for (const o of state.orders) {
      const row = orderRow(o);
      if (row !== null) orders.push(row);
    }
  }
  const elsewhere: string[] = [];
  if (Array.isArray(state.elsewhere)) {
    for (const o of state.elsewhere) {
      const text = orderText(o);
      if (text !== null) elsewhere.push(text);
    }
  }
  const n = Number.isSafeInteger(state.others) && state.others > 0 ? state.others : 0;
  let elsewhereMore: string | null = null;
  if (elsewhere.length > 0) {
    if (n > elsewhere.length) elsewhereMore = `and ${n - elsewhere.length} more placed elsewhere`;
  } else if (n > 0) {
    elsewhereMore = `${n} ${n === 1 ? 'order' : 'orders'} placed elsewhere also ${n === 1 ? 'rests' : 'rest'} here`;
  }
  const offered = Number.isSafeInteger(state.offered) && state.offered > 0 ? state.offered : 0;
  return { position, canClose, closeNote, ordersKnown: true, orders, elsewhere, elsewhereMore, offered };
}

// ---- the results ----------------------------------------------------------------------------------------------------------------

const CHECK_ORDERS = 'Look at the orders list before trying again.';

/** Kalshi's words for a code this window knows, as a sentence with its trailing space; nothing for a code it doesn't (an unknown result isn't called refused). */
const knownWords = (code: unknown): string => (typeof code === 'string' && Object.hasOwn(REASONS, code) ? `${sentence(REASONS[code] as string)} ` : '');

/**
 * A place's result in plain words. `postOnly` is the toggle the order was sent with: a placed order with post-only off may have filled at once, all or
 * part, so its words don't say it rests whole. Only an explicit `true` says it rests whole: absent or anything else gives the careful words, which are
 * true either way.
 */
export function placeText(r: TicketPlaceResult, postOnly?: boolean): string {
  switch (r.kind) {
    case 'placed':
      return postOnly === true
        ? 'Placed: it rests on the book until it fills or you cancel it.'
        : 'Placed: any part that did not fill at once rests until it fills or you cancel it.';
    case 'refused':
      return sentence(`not placed: ${reasonText(r.reason)}`);
    case 'not-placed':
      return sentence(`not placed: ${reasonText(r.code)}`);
    case 'unknown':
      // Kalshi's own words for a refusal that doesn't prove nothing was placed (Kenning's decision 40): the order may have gone all the same.
      return `${knownWords(r.code)}The order may have gone. ${CHECK_ORDERS}`;
    default:
      return `The order may have gone. ${CHECK_ORDERS}`;
  }
}

export function cancelText(r: TicketCancelResult): string {
  switch (r.kind) {
    case 'canceled':
      return 'Cancelled.';
    case 'not-confirmed':
      return 'Kalshi did not confirm the cancel: the order may still rest. Look at the orders list.';
    case 'not-sent':
      return sentence(`the cancel was not sent: ${reasonText(r.reason)}`);
    default:
      return 'Kalshi did not confirm the cancel: the order may still rest. Look at the orders list.';
  }
}

const putBackNote = (n: number): string =>
  Number.isSafeInteger(n) && n > 0 ? ` ${n} cancelled ${n === 1 ? 'order' : 'orders'} can be put back.` : '';

export function closeText(r: TicketCloseResult): string {
  switch (r.kind) {
    case 'refused':
      return sentence(`not closed: ${reasonText(r.reason)}`);
    case 'flat':
      return r.fractionLeft
        ? 'Nothing more improvedbroccoli can close: less than a whole contract is left. Close it on Kalshi’s site.'
        : 'Already flat: nothing to close.';
    case 'blocked':
      return 'An order improvedbroccoli did not place closes this position too. Cancel it on Kalshi’s site, then close again.';
    case 'not-placed':
      return `${sentence(`the close was not placed: ${reasonText(r.reason)}`)}${putBackNote(r.putBack)}`;
    case 'unknown':
      return `${knownWords(r.code)}The close may have gone, and may have filled. Check the position before closing again or putting orders back.`;
    case 'placed': {
      // A close is immediate-or-cancel: when it answers it has ended, and what did not fill is gone, not resting.
      const filled = typeof r.filled === 'number' && Number.isSafeInteger(r.filled) && r.filled >= 0 ? r.filled : null;
      const left = typeof r.left === 'number' && Number.isSafeInteger(r.left) && r.left >= 0 ? r.left : null;
      // The Close sends whole contracts only (KaDesk's decision 46): what it can't close (under a whole contract) is closed on Kalshi's site. Said
      // by what is left, so it never contradicts the figure before it: nothing when flat; the fraction's own words when one is left.
      const fraction =
        left === 0
          ? ''
          : left === null
            ? r.fractionLeft
              ? ' A fraction of a contract is closed on Kalshi’s site.'
              : ''
            : left < ONE_CONTRACT
              ? ' Less than a whole contract stays open: close it on Kalshi’s site.'
              : left % ONE_CONTRACT !== 0
                ? ' The fraction of a contract is closed on Kalshi’s site.'
                : '';
      if (filled === null) return `Close placed. Check the position.${fraction}`;
      if (filled === 0) {
        if (left === 0) return 'The close filled nothing and has ended. The position is flat.';
        if (left === null) return `The close filled nothing and has ended. Check the position.${fraction}`;
        return `The close filled nothing and has ended. The position is unchanged (${contractsText(left)} left).${fraction}`;
      }
      if (left === 0) return 'Closed and filled.';
      if (left === null) return `Closed ${contractsPhrase(filled)}. The rest of the close has ended. Check the position.${fraction}`;
      if (left < ONE_CONTRACT) return `Closed ${contractsPhrase(filled)}; ${contractsText(left)} left. The rest of the close has ended.${fraction}`;
      // At least a whole contract is left: the Close can close it.
      const again = left % ONE_CONTRACT !== 0 ? ' Close again for the whole contracts; the fraction is closed on Kalshi’s site.' : ' Close again to finish.';
      return `Closed ${contractsPhrase(filled)}; ${contractsText(left)} left. The rest of the close has ended.${again}`;
    }
    default:
      return 'The close may have gone, and may have filled. Check the position before closing again or putting orders back.';
  }
}

const wholeCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

const TAKE_NOTHING_FILLED =
  'Nothing filled: the best price moved or was taken before the order arrived, or it would have traded against your own resting order (Kalshi doesn’t trade an order against your own resting order). Nothing is resting.';

/**
 * The take's result in plain words. The result carries no fill price, so a fill states only its bound: the limit the core sent the order at (the
 * result's `limit`, on the order's own side, worked out at the press), and the fill was at that price or better ("at 49¢ or better" for a buy whose
 * limit is 49¢, "at 39¢ or better" for a sell whose limit is 39¢). A result whose `limit` isn't a price falls back to `limit` here, the take's slippage
 * limit from its preview (`TakeView.limit`), which the book may have moved from by the press; without either no price is claimed. The price the window
 * showed is never claimed: the take goes at its limit, up to 3 ticks worse. An immediate-or-cancel order has ended when it answers: what did not fill
 * is gone, nothing rests.
 */
export function takeText(r: TicketTakeResult, limit: number | null = null): string {
  const sent: unknown = (r as { limit?: unknown }).limit;
  const at = priceUnits(sent) ? sent : priceUnits(limit) ? limit : null;
  const bound = at !== null ? ` at ${centsText(at)} or better` : '';
  switch (r.kind) {
    case 'refused':
      return sentence(`not taken: ${reasonText(r.reason)}`);
    case 'not-placed':
      return `${sentence(`not taken: ${reasonText(r.code)}`)} Nothing was placed.`;
    case 'unknown':
      return `${knownWords(r.code)}The take may have gone, and may have filled. Check the position before taking again.`;
    case 'filled':
    case 'partial': {
      if (!wholeCount(r.filled) || !wholeCount(r.left)) return 'The take was placed, but improvedbroccoli could not read how much filled. Check the position.';
      if (r.filled === 0) return TAKE_NOTHING_FILLED;
      if (r.left === 0) return `Filled: took ${contractsPhrase(r.filled)}${bound}. Nothing is resting.`;
      return `Partly filled: took ${contractsText(r.filled)} of ${contractsPhrase(r.filled + r.left)}${bound}. The other ${contractsText(r.left)} could not be filled${bound === '' ? '' : ' at that price'} and has been cancelled. Nothing is resting.`;
    }
    case 'none':
      return TAKE_NOTHING_FILLED;
    case 'unreadable':
      return 'The take was placed, but improvedbroccoli could not read how much filled. Check the position.';
    default:
      return 'The take may have gone, and may have filled. Check the position before taking again.';
  }
}

export function putBackText(r: TicketPutBackResult): string {
  switch (r.kind) {
    case 'none':
      return 'Nothing to put back.';
    case 'refused':
      if (r.reason === 'no-answer' || r.reason === 'unknown') return `Put-back not confirmed: some orders may have gone. ${CHECK_ORDERS}`;
      return sentence(`not put back: ${reasonText(r.reason)}`);
    case 'done': {
      const parts: string[] = [];
      if (r.placed > 0) parts.push(`${r.placed} placed`);
      if (r.refused > 0) parts.push(`${r.refused} refused`);
      if (r.dropped > 0) parts.push(`${r.dropped} dropped`);
      const head = parts.length > 0 ? `Put back: ${parts.join(', ')}.` : 'Put back: nothing was placed.';
      return r.unknown > 0 ? `${head} ${r.unknown} may have gone. ${CHECK_ORDERS}` : head;
    }
    default:
      return `Put-back not confirmed: some orders may have gone. ${CHECK_ORDERS}`;
  }
}
