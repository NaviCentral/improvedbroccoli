/**
 * The perps gateway, part 5d-1: an entry and its stop (GUARDED: the money path; the perps phase's step 5d; decisions 30, 33 to 44, 49
 * and 50; docs/perps-gateway.md, "5d-1: an entry and its stop", and "5f-2: on the app's subaccount"). It sends a perps entry (a take or a resting post-only order, or an add) with the
 * app's margin order group, and at the entry's first fill sets the position's Kalshi-held stop and confirms it, or asks for a close at
 * once. It does no I/O of its own: the margin order client, the reads, the shared stops and the margin feed's events come in through its
 * options (step 5e wires them). Nothing is kept on disk (no perps ledger before step 7): the entries and their stops are in memory.
 *
 * - **An entry** (`place`) goes one intent at a time, through the create's answer, so a second intent's fresh reads see the first's
 *   order. Its checks before any read: a stop of the gateway (`stopped`), the environment (`simulated`: a simulated run or any environment
 *   but production), a key held for cancels only (`cancels-only`), a press of the kill switch under way (`stopping`), the shared error
 *   alarm (`error-alarm`), the trading lock (`locked`: entries are refused, decision 41), the app's perps subaccount (`no-subaccount`,
 *   decision 50), the app's margin group (`no-order-group`,
 *   decisions 40 and 44), and for a resting entry the margin feed (`feed-not-live`, decision 44). Each look fails closed: a throw, or
 *   anything but the plain "go" answer, refuses.
 * - **The reads,** fresh, each within `READ_DEADLINE_MS` (`reads-failed` otherwise): the market and its book, the app's subaccount's perps
 *   positions and resting orders, the market's taker fee rate, the day's loss and the settled margin funds. With a position open in the intent's market
 *   (an add) the market's exit triggers too: an add goes only while one is `active` and the read skipped none (`no-active-stop`).
 *   Then `judgeEntry` (perps/limits.ts; decisions 30, 35, 36 and 42), whose refusal word is the gateway's.
 * - **The create** is looked at again right before it is sent (the same checks), then sent once with the order client's own last look
 *   (`mayStillSend`: the checks and the group still the one sent): limit only, a take `immediate_or_cancel`, a resting entry
 *   `good_till_canceled`, post-only and `cancel_order_on_pause` (decision 44); never reduce-only; `taker_at_cross` (decision 44); the
 *   app's margin group; the order key (a new random UUID) as its client order ID. A refusal Kalshi gave (a status other than 0) or an
 *   unknown outcome counts once toward the shared error alarm. An unknown outcome is looked up by its client order ID: at once, then at
 *   each watch, until found or `LOOKUP_TRIES` lookups have found nothing.
 * - **One stop per market** (the owner's 86a): the stop of the latest entry sent in a market, adopted right before its create is sent
 *   (a fill can reach the feed before the create's answer), which was judged against the position and every resting entry; an entry
 *   that ends with nothing filled gives the market back the stop it had (decision 52's 155a), unless a later entry set another; one that
 *   had none before it leaves the market with no stop of the app's (157a): a press's end and a system fill there set nothing, as before
 *   it. One found filled after it gave its stop back takes its own again, unless a later entry set another (158a). Every set in the
 *   market uses it, so an older entry's fill never puts back a stop judged for a smaller position. The entry keeps its own copy of the
 *   intent, taken before its checks.
 * - **The stop at the first fill** (decision 33): an entry's first fill, from the create's answer, the margin feed (a fill or an order
 *   update naming its order ID or client order ID) or the watch's read, sets the market's stop at once (an add sets it again, for the
 *   whole position), whatever the press, the lock or the alarm say: it only protects. It is Kalshi's cross exit trigger on the whole
 *   position, a bracket, in the app's subaccount (decisions 49 and 50's 119a). It counts only `active` and as set: the set's own answer,
 *   or else a read of the market's triggers showing one `active` whose kind and legs are the ones sent, with none skipped, up to
 *   `CONFIRM_TRIES` reads `CONFIRM_GAP_MS` apart. Then the position must be in the app's subaccount (decision 50's 120a, replacing
 *   decision 38's isolated margin): the feed's fill naming it, or else a positions read of the subaccount showing it, read the same way.
 *   A stop Kalshi refuses is sent again, up to `STOP_SET_TRIES` tries `STOP_SET_GAP_MS` apart (decision 51's 134a: a stop sent at the
 *   fill can reach Kalshi before the position does), unless a resend can't clear it (138a: a leg the mark has passed, a stop past
 *   liquidation); one refused on every try or for good, or never confirmed, asks for a close at once
 *   (`closeAtOnce`, the closes' part, 5d-2) with its reason; a
 *   position the feed found in another subaccount, or one no read confirmed in the app's, asks for one (`outside-subaccount`) and raises
 *   the page's alert (`alert`). A fill the feed found outside sets no stop: the close and the alert come at once.
 * - **A later fill** (85a) re-checks: one read of the market's triggers, and the stop is set again (and confirmed, as above) unless the
 *   market's stop is active as sent: a stop that fired and closed the position doesn't cover a fill that opens it again. Fills that come
 *   while a set or a re-check runs are looked at once more after it. **A position that closes** (a fill from the feed leaving it at 0)
 *   cancels the app's resting entries in that market, so a remainder can't open it again; an entry whose create was in flight then is
 *   cancelled once it is placed. A feed fill never adds to an entry's count (a read's `fillCount` is the count), so it can't hide a
 *   later fill from the reads.
 * - **Settling** (the reviews; the owner's 87a): no new entry (`settling`) while a stop is being set or re-checked, an entry of unknown
 *   outcome is being looked up, or one found through the feed hasn't been read yet; nor, after a fill of the app's own in a market, until
 *   a positions read shows that market's position at least as large as the app knows it is, for at most `SETTLE_MAX_MS`, or until the feed
 *   reports the position closed. The position the app knows (`known`, per market, signed) is the read the last entry there was judged
 *   on, plus every fill of the app's own since (whichever entry it came from), or the feed's position after a fill in the app's own
 *   subaccount; a fill in another subaccount (a hand position on cross) moves nothing.
 *   A fill that comes after the reads (`fillEpoch` moved) withdraws the entry at the create's last look.
 *   Kalshi's reads lag its writes by a few seconds, and an entry is judged only on Kalshi's own numbers. The app's own resting entries count in the resting read, matched by
 *   order ID (or added in full when the read gives none), even before Kalshi's read shows them.
 * - **A position that reopens** (a fill after the feed reported the market's position closed, or after the feed dropped, when the
 *   gateway can't know what closed) gets its stop set, not re-checked: a lagging trigger read could still show the stop that fired. A
 *   system fill that leaves the app's position open (a stop's partial exit) sets the stop again; and an app entry's later fill that
 *   the feed found outside the app's subaccount sets it again, so the subaccount check sees it (decision 50's 120a).
 * - **An order Kalshi answers "not found"** (unverified whether an ended margin order reads so) is looked for by its client order ID in
 *   the market's orders; one neither read finds for `LOOKUP_TRIES` watches is no longer counted. An entry of unknown outcome found (by a lookup, the feed or a read) is
 *   cancelled if its position closed meanwhile, and one found after its lookups gave up is watched, counted and protected again.
 * - **An add** goes only while the position has a real stop: an active trailing stop, or an active bracket with a stop-loss leg.
 * - **The subaccount** may be confirmed by the feed: an app entry's fill names the subaccount it landed in, and that counts as the read,
 *   once: the next set uses it up, so a later position is read again.
 * - **What the app put outside its subaccount** (the owner's 130a): per market and subaccount, the signed sum of the app's own entry fills
 *   the feed named outside the app's subaccount, less its own close orders' fills there, so a close there takes at most what the app put
 *   there and never a position it didn't open (decisions 5 and 45); a fill there leaving the position at 0 clears it (`outsideNetOf`).
 * - **The app's subaccount** (decisions 49 and 50): while there is none (anything but an integer 1 to 63, or a throw) entries are refused
 *   (`no-subaccount`, after the lock); an entry holds the one it was judged in through its create's last look, and its create names it.
 *   The market's stop is set and read there, the app's position is the one there, and an entry's cancels name it. The lookups read every
 *   subaccount's orders, so an order is found wherever it landed. **A trailing stop** is refused (`trailing-stop`) until step 8: the
 *   cross stop the app sets is a bracket (119a).
 * - **A resting entry's watch** (decision 44): while it rests it is read every `WATCH_MS` (`getOrder`); a fill or its end comes from the
 *   feed or the read, whichever is first. When the margin feed drops, the gateway cancels its resting entries, and an entry placed (or
 *   found) resting while the feed is down is cancelled as it is placed. A cancel's answer ends nothing by itself: the order is read
 *   after it, so a fill the dropping feed missed still gets its stop, and an entry the read can't settle stays watched.
 * - **A close under way** in the market (the closes' part, 5d-2: `closing`) refuses new entries there (`closing`, decision 45), at the
 *   checks, the looks again and the create's last look. The closes' part asks it to cancel the market's resting entries first
 *   (`cancelEntriesIn`, decision 37) and for the subaccount the feed named on the app's fills there (`subaccountOf`, decision 45).
 * - **The start-up** (decision 39; perps/start-up.ts, step 5d-3): until it has cancelled the app's resting entries left from an earlier
 *   run (`startedUp`; left out, it has), entries are refused (`starting`), checked after the group and before the settling and the feed,
 *   at the checks, the looks again and the create's last look; anything but a plain true, or a throw, refuses.
 * - It never sends anything but an entry's create, its trigger set and the cancels of its resting entries; the closes are 5d-2's
 *   (perps/closer.ts).
 * - **Lines** are fixed phrases with counts only: never an order ID, a client order ID, a price or a count. Nothing here throws, and
 *   `place` never rejects.
 */
import { randomUUID } from 'node:crypto';
import type { PerpPosition } from '../kalshi/margin-account';
import type { ExitTriggerRequest, KalshiExitTrigger, MarginCreateOutcome, MarginOrderClient, MarginOrderRequest } from '../kalshi/orders-margin';
import type { MarginFill, MarginOrderUpdate } from '../live/private-margin-messages';
import type { StoppingView } from '../gateway/stopping-state';
import { judgeEntry, type PerpEntryIntent, type PerpEntryRefusal, type PerpMarketView, type PerpRestingView, type PerpStop } from './limits';

/** Each read's deadline. */
export const READ_DEADLINE_MS = 5_000;
/** How often a resting entry is read, as the feed's backstop (decision 44). */
export const WATCH_MS = 5_000;
/** How many reads may confirm a stop as active, or a position in the app's subaccount, and how far apart. */
export const CONFIRM_TRIES = 3;
export const CONFIRM_GAP_MS = 1_000;
/**
 * How many times a stop Kalshi refuses is sent, the first included, and how far apart (decision 51's 134a): Kalshi refused a stop sent at
 * the fill and took the same one 0.1 s later (check 5f-2), likely as the position wasn't open on its side yet.
 */
export const STOP_SET_TRIES = 5;
export const STOP_SET_GAP_MS = 250;
/**
 * Kalshi's refusals a resend can't clear (decision 51's 138a): the mark already past a leg, or the stop past liquidation. The position is
 * closed at once on the first.
 */
const FINAL_STOP_REFUSALS: ReadonlySet<string> = new Set(['stop_loss_already_breached', 'take_profit_already_breached', 'stop_loss_past_liquidation']);
/** How many lookups an entry of unknown outcome gets (one at once, then one at each watch). */
export const LOOKUP_TRIES = 12;
/** How long, at most, entries wait after a fill for the positions read to show it (the owner's 87a). */
export const SETTLE_MAX_MS = 30_000;

export type PerpsGatewayRefusal =
  | 'stopped'
  | 'simulated'
  | 'cancels-only'
  | 'stopping'
  | 'error-alarm'
  | 'locked'
  /** No perps subaccount of the app's (decision 50), or it changed while the entry was judged. */
  | 'no-subaccount'
  | 'no-order-group'
  | 'feed-not-live'
  /** A trailing stop: the cross stop is a bracket until step 8 (decision 50's 119a). */
  | 'trailing-stop'
  | 'reads-failed'
  | 'no-active-stop'
  /** A stop is being set or re-checked, or an entry of unknown outcome is being looked up: the reads may not show it yet. */
  | 'settling'
  /** A close runs in the market (decision 45). */
  | 'closing'
  /** The start-up hasn't yet cancelled the app's resting entries left from an earlier run (decision 39; perps/start-up.ts). */
  | 'starting'
  /** Something in the run threw: refused, nothing sent. */
  | 'failed'
  | PerpEntryRefusal;

export type PerpsPlaceResult =
  | { kind: 'refused'; reason: PerpsGatewayRefusal }
  /** Kalshi took it: what filled at once and what rests, 0.01-contract units. */
  | { kind: 'placed'; orderKey: string; orderId: string; filled: number; resting: number }
  /** Nothing was placed: Kalshi's code, or the order client's own refusal (nothing sent). */
  | { kind: 'not-placed'; orderKey: string; code: string }
  /** It may or may not be placed; the gateway looks it up by its client order ID. */
  | { kind: 'unknown'; orderKey: string };

/** `outside-subaccount`: a position of the app's the feed found in another subaccount, or no read confirmed in its own (decision 50's 120a). */
export type CloseWhy = 'stop-refused' | 'stop-unconfirmed' | 'outside-subaccount';

/** The reads an entry needs, each fresh (the core's, step 5e). */
export interface PerpsReads {
  market(ticker: string): Promise<PerpMarketView>;
  /** The app's subaccount's perps positions (perps/reads.ts `positions`, decision 50's 121a). */
  positions(): Promise<PerpPosition[]>;
  /** The app's subaccount's resting perps orders. */
  resting(): Promise<PerpRestingView[]>;
  /** The market's taker fee rate as exact decimal text, or undefined when Kalshi gave none. */
  takerRate(ticker: string): Promise<string | undefined>;
  /** The day's loss so far (perps/limits.ts `dayLoss`, from fills a minute before the PC's local day and the day's funding). */
  dayLoss(): Promise<number>;
  settledFunds(): Promise<number | null>;
}

export interface PerpsGatewayOptions {
  environment: unknown;
  synthetic: unknown;
  orders: Pick<MarginOrderClient, 'create' | 'getOrder' | 'getOrders' | 'cancel' | 'setCrossExitTrigger' | 'getCrossExitTriggers'>;
  reads: PerpsReads;
  /** A press of the kill switch under way (decision 43); anything but a plain false is one. */
  stopping: Pick<StoppingView, 'isStopping'>;
  /** The trading lock; anything but a plain false is set. */
  tradingLocked: () => boolean;
  /** Whether the trading key may place orders (not one held for cancels only); anything but a plain true refuses. */
  ordersKeyAllows: () => boolean;
  /** The error alarm both gateways share (decision 44): `on()` refuses new entries, `note()` counts a failed request. */
  alarm: { on(): boolean; note(): void };
  /** The app's margin order group (decisions 40 and 44); undefined while there is none. */
  groupId: () => string | undefined;
  /** The app's perps subaccount at each look (decision 50); anything but an integer 1 to 63, or a throw, is none. */
  subaccount: () => number | undefined;
  /** Whether the margin feed is live (decision 44). */
  feedLive: () => boolean;
  /** Asks the closes' part (5d-2) for a close at once of the market's position (decision 33; decision 50's 120a). */
  closeAtOnce: (ticker: string, why: CloseWhy) => void;
  /** The page's alert (decision 50's 120a: a position of the app's outside its subaccount). */
  alert: (what: 'outside-subaccount') => void;
  /** Whether a close runs in the market (the closes' part, decision 45): entries there are refused. Left out, none does. */
  closing?: (ticker: string) => boolean;
  /** Whether the start-up is done (perps/start-up.ts, decision 39); anything but a plain true refuses entries (`starting`). Left out, it is. */
  startedUp?: () => boolean;
  /** Told the code of an entry Kalshi refused (a status other than 0): the margin group keeper trips on its limit's (decision 52's 150a). */
  onRefused?: (code: string) => void;
  newOrderKey?: () => string;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  log: (line: string) => void;
}

export interface PerpsGateway {
  /** One entry. Never rejects. */
  place(intent: PerpEntryIntent): Promise<PerpsPlaceResult>;
  /** The margin feed's fill. Never throws. */
  onFill(fill: MarginFill): void;
  /** The margin feed's order update. Never throws. */
  onOrderUpdate(update: MarginOrderUpdate): void;
  /** The margin feed went live, or dropped: a drop cancels the gateway's resting entries (decision 44). Never throws. */
  onFeedState(live: boolean): void;
  /** For a close (decision 37): cancels the app's resting entries in the market and reads them back; one in flight is cancelled once placed. Never rejects. */
  cancelEntriesIn(ticker: string): Promise<void>;
  /** For a close (decision 45): the subaccount the feed named on the app's own fills in the market; undefined when none did. */
  subaccountOf(ticker: string): number | undefined;
  /** For a close (its 87a): the market's position as the gateway knows it now, signed; undefined when it knows none. */
  knownPosition(ticker: string): number | undefined;
  /** For a close outside the app's subaccount (130a): what the app's own fills put in that subaccount in the market, signed, less its closes' fills there; 0 when none. */
  outsideNetOf(ticker: string, subaccount: number): number;
  /** For a close (93a): a close order about to be sent; its fills move the known position toward 0 once, from the feed or the answer. */
  noteCloseOrder(ticker: string, clientOrderId: string): void;
  /** For a close (93a): what a close order's answer says it filled (the part the feed hasn't reported moves the known position). */
  noteCloseFill(clientOrderId: string, fillCount: number): void;
  /**
   * A press of the kill switch ended (decision 52's 144a and 154a): of `open`, the markets Kalshi's read shows open in the app's
   * subaccount (left out: the ones the gateway knows open), each it holds a stop for has it read, and set again unless it is active as
   * sent (a stop that can't be set closes the position at once, as at a fill). Answers the ones it holds no stop for. Never throws.
   */
  afterPress(open?: readonly string[]): string[];
  /** Ends it: no entry, read, set or timer after this. */
  stop(): void;
}

interface Entry {
  key: string;
  intent: PerpEntryIntent;
  orderId?: string;
  /** What has filled, as last known, 0.01-contract units. */
  filled: number;
  /** What rests, as last known. */
  resting: number;
  /** The first fill has been seen: the stop is being set or was. */
  protecting: boolean;
  ended: boolean;
  /** An entry of unknown outcome not found yet, and the lookups it has had. */
  lookingUp: boolean;
  lookups: number;
  watch: unknown;
  hasWatch: boolean;
  /** When its create was sent (the lookup reads the orders from a minute before it). */
  sentAtMs: number;
  /** Its market's position closed while its create was in flight (85a): it is cancelled once it is placed. */
  closedInFlight: boolean;
  /** What rests is known from Kalshi (a create's answer, an order update or a read), not only from a feed fill. */
  restingKnown: boolean;
  /** Its lookups gave up (it was ended for that alone): found later, it is watched, counted and protected again. */
  givenUp: boolean;
  /** The market's position, signed (positive long), in the read it was judged on (87a). */
  judgedPosition: number;
  /** Watches in a row whose read answered "not found" and whose lookup by client order ID found nothing either. */
  notFound: number;
  /** The subaccount its create named (decision 50): it is cancelled there. */
  account: number;
  /** The market's stop before this entry adopted its own (86a), given back if it ends with nothing filled (decision 52's 155a). */
  stopBefore: PerpStop | undefined;
  /** It ended with nothing filled and gave the market back `stopBefore` (155a, 157a): its first fill, found later, takes its own back (158a). */
  gaveBack: boolean;
}

/** One market's stop (86a): the latest entry's, and whether a set or a re-check runs, with what to do once more after it. */
interface MarketStop {
  /** None while the market's entries this run ended with nothing filled and none had a stop before it (decision 52's 157a). */
  stop: PerpStop | undefined;
  running: boolean;
  again: StopMode | undefined;
  /** The feed reported the market's position closed: the next fill's stop is set, not re-checked. */
  reopened: boolean;
  /** An app entry's fill named the subaccount it landed in: the app's ('in') or another ('outside'), decision 50's 120a. */
  placeHint: 'in' | 'outside' | undefined;
  /** After a fill of the app's own (87a): the position a read must show, at least, and until when entries wait for it. */
  need: { size: number; untilMs: number } | undefined;
  /** The market's position as the app knows it, signed (87a); undefined before any read or fill set it. */
  known: number | undefined;
  /** The subaccount the app's own fills in the market came in, from the feed; undefined before one named it. */
  subaccount: number | undefined;
  /** The app's subaccount the market's entries named, the latest sent (decision 50): the stop is set and read there. */
  account: number;
  /** Per subaccount outside the app's: the app's own entry fills there, signed, less its close orders' fills there (130a). */
  outsideNet: Map<number, number>;
}

const TIMED_OUT: unique symbol = Symbol('timed out');

/** The margin kinds Kalshi documents for a subaccount (`subaccount_type`). */
const MARGIN_KINDS: ReadonlySet<string> = new Set(['cross', 'isolated', 'auto_rebalance', 'managed_isolated', 'swaps']);
/** Why the market's stop is set or read: an entry's first fill (`set`), a later fill (`recheck`), or a press's end (`press`, 144a). */
type StopMode = 'set' | 'recheck' | 'press';

/** A fill's margin kind in fixed words: Kalshi's word when it is one it documents, never another text. */

function marginKindOf(kind: unknown): string {
  return typeof kind === 'string' && MARGIN_KINDS.has(kind) ? `${kind} margin` : 'an unnamed kind of margin';
}
/** A subaccount number's class (0 the primary account, 1 to 63 numbered, 64 to 4095 a market's isolated one): never the number. */
function subaccountClassOf(n: unknown): string {
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) return 'no subaccount named';
  if (n === 0) return 'the primary account';
  if (n >= 1 && n <= 63) return 'a numbered subaccount';
  if (n >= 64 && n <= 4095) return "a market's isolated subaccount";
  return 'an unknown subaccount';
}

export function createPerpsGateway(o: PerpsGatewayOptions): PerpsGateway {
  const newOrderKey = o.newOrderKey ?? ((): string => randomUUID());
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written harms nothing
    }
  };
  const quietly = (fn: () => void, line: string): void => {
    try {
      fn();
    } catch {
      log(line);
    }
  };

  const now = o.now ?? Date.now;
  let stopped = false;
  let turn: Promise<unknown> = Promise.resolve();
  const byKey = new Map<string, Entry>();
  const byOrderId = new Map<string, Entry>();
  const markets = new Map<string, MarketStop>();
  /** Sets and re-checks under way. */
  let settlingCount = 0;
  /** Bumped by every fill of the app's own and every feed position change (87a): an entry judged before it waits for the reads. */
  let fillEpoch = 0;
  /**
   * The closes' orders (93a): their market; what the feed has reported of their fills (`fed`) and what their answer said (`answered`), kept
   * apart, since either may come first; and how much has moved the known position (`applied`: the larger of the two, moved once).
   */
  const closeOrders = new Map<string, { ticker: string; fed: number; answered: number; applied: number }>();

  /** A close order's fills grew (93a): the known position moves toward 0 by what the larger of the feed's sum and the answer's count added. */
  const applyClose = (co: { ticker: string; fed: number; answered: number; applied: number }, moveKnown: boolean): void => {
    const now = Math.max(co.fed, co.answered);
    const by = now - co.applied;
    if (by <= 0) return;
    co.applied = now;
    if (moveKnown) knownToward0(co.ticker, by);
  };

  /** A close's fill of `by` the feed's position didn't give (93a): the known position moves toward 0, and the wait with it. */
  const knownToward0 = (ticker: string, by: number): void => {
    const m = markets.get(ticker);
    if (m === undefined || m.known === undefined || !(by > 0)) return;
    m.known = m.known > 0 ? Math.max(0, m.known - by) : Math.min(0, m.known + by);
    if (m.need !== undefined) m.need = m.known !== 0 ? { size: Math.abs(m.known), untilMs: m.need.untilMs } : undefined;
  };

  /** The app's own positions in a market (decision 50): those in the subaccount its entry names. */
  const ownIn = (ps: readonly PerpPosition[], ticker: string, account: number): PerpPosition[] =>
    ps.filter((p) => p.ticker === ticker && p.subaccount === account);

  /**
   * The app's own subaccount in a market: the one its entries there name (decision 50). A fill elsewhere moves nothing of the app's known
   * position, an outside fill's subaccount included (the review: a hand fill there must not end the wait, and the app's stop in its own
   * subaccount must still be set again after a partial exit).
   */
  const ownAccountOf = (m: MarketStop): number => m.account;

  /** The app's perps subaccount now (decision 50): an integer 1 to 63, else none; a throw is none. */
  const subNow = (): number | undefined => {
    try {
      const n: unknown = o.subaccount();
      return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 63 ? n : undefined;
    } catch {
      return undefined;
    }
  };

  /** Resolves to the value, or TIMED_OUT after `ms`; a rejection or a throw rejects. */
  const within = <T>(fn: () => Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> =>
    new Promise((resolve, reject) => {
      let t: unknown;
      let done = false;
      try {
        t = setTimer(() => {
          if (done) return;
          done = true;
          resolve(TIMED_OUT);
        }, ms);
      } catch {
        // without a deadline the read still runs
      }
      let p: Promise<T>;
      try {
        p = fn();
      } catch (e) {
        p = Promise.reject(e);
      }
      p.then(
        (v) => {
          if (done) return;
          done = true;
          try {
            clearTimer(t);
          } catch {
            // the read is done either way
          }
          resolve(v);
        },
        (e) => {
          if (done) return;
          done = true;
          try {
            clearTimer(t);
          } catch {
            // the read failed either way
          }
          reject(e);
        },
      );
    });

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      try {
        setTimer(resolve, ms);
      } catch {
        resolve();
      }
    });

  /** The checks before the reads and again before the send; the first that refuses, or undefined. Each fails closed. */
  const checkWord = (resting: boolean): PerpsGatewayRefusal | undefined => {
    if (stopped) return 'stopped';
    if (o.synthetic !== false || o.environment !== 'production') return 'simulated';
    try {
      if (o.ordersKeyAllows() !== true) return 'cancels-only';
    } catch {
      return 'cancels-only';
    }
    try {
      if (o.stopping.isStopping() !== false) return 'stopping';
    } catch {
      return 'stopping';
    }
    try {
      if (o.alarm.on() !== false) return 'error-alarm';
    } catch {
      return 'error-alarm';
    }
    try {
      if (o.tradingLocked() !== false) return 'locked';
    } catch {
      return 'locked';
    }
    if (subNow() === undefined) return 'no-subaccount';
    if (groupNow() === undefined) return 'no-order-group';
    if (o.startedUp !== undefined) {
      try {
        if (o.startedUp() !== true) return 'starting';
      } catch {
        return 'starting';
      }
    }
    if (settlingCount > 0 || [...byKey.values()].some((x) => x.lookingUp || (!x.ended && x.orderId !== undefined && !x.restingKnown))) return 'settling';
    if (resting) {
      try {
        if (o.feedLive() !== true) return 'feed-not-live';
      } catch {
        return 'feed-not-live';
      }
    }
    return undefined;
  };

  const groupNow = (): string | undefined => {
    try {
      const g = o.groupId();
      return typeof g === 'string' && g.length > 0 ? g : undefined;
    } catch {
      return undefined;
    }
  };

  const noteAlarm = (): void => quietly(() => o.alarm.note(), 'perps gateway: the error alarm could not be told');

  /** Whether a close runs in the market (decision 45); a throw counts as one running. */
  const closingIn = (ticker: string): boolean => {
    try {
      return o.closing !== undefined && o.closing(ticker) !== false;
    } catch {
      return true;
    }
  };

  // ---- an entry's record
  const track = (e: Entry, orderId: string | undefined): void => {
    byKey.set(e.key, e);
    if (orderId !== undefined && orderId.length > 0) {
      e.orderId = orderId;
      byOrderId.set(orderId, e);
    }
  };

  const endEntry = (e: Entry): void => {
    e.ended = true;
    e.resting = 0;
    unwatch(e);
    // Decision 52's 155a: an entry that ends with nothing filled gives the market back the stop it had, unless a later entry set another;
    // 157a: one that had none before it leaves the market with none of the app's.
    const m = markets.get(e.intent.ticker);
    if (e.filled === 0 && m !== undefined && m.stop === e.intent.stop) {
      m.stop = e.stopBefore;
      e.gaveBack = true;
      log(
        e.stopBefore !== undefined
          ? "perps gateway: an entry ended with nothing filled; the market's stop is the one before it"
          : 'perps gateway: an entry ended with nothing filled; the app holds no stop for the market, as before it',
      );
    }
  };

  // ---- the market's stop (decision 33; the owner's 85a and 86a; decision 50's 119a and 120a)
  const stopRequest = (ticker: string, stop: PerpStop): ExitTriggerRequest =>
    stop.kind === 'bracket'
      ? { ticker, kind: 'bracket', stopLossPrice: stop.stopLossPrice, takeProfitPrice: stop.takeProfitPrice }
      : stop.trailAmount !== undefined
        ? { ticker, kind: 'trailing', trailAmount: stop.trailAmount }
        : { ticker, kind: 'trailing', trailBps: stop.trailBps };

  /** Whether a trigger is the stop sent: its market, kind, and legs or trail (a leg read absent is null). */
  const matches = (t: KalshiExitTrigger, ticker: string, stop: PerpStop): boolean => {
    if (t.ticker !== ticker || t.kind !== stop.kind) return false;
    if (stop.kind === 'bracket') return (t.stopLossPrice ?? null) === stop.stopLossPrice && (t.takeProfitPrice ?? null) === stop.takeProfitPrice;
    return stop.trailAmount !== undefined ? t.trailAmount === stop.trailAmount : t.trailBps === stop.trailBps;
  };

  /** Whether a read of the market's triggers shows the stop sent, `active`, with none skipped; up to `tries` reads CONFIRM_GAP_MS apart. */
  const stopActive = async (ticker: string, stop: PerpStop, tries: number): Promise<boolean> => {
    for (let i = 0; i < tries; i++) {
      if (stopped) return false;
      if (i > 0) await sleep(CONFIRM_GAP_MS);
      if (stopped) return false;
      try {
        const account = markets.get(ticker)?.account;
        if (account === undefined) continue;
        const read = await within(() => o.orders.getCrossExitTriggers(ticker, { subaccount: account }, stop.kind), READ_DEADLINE_MS);
        if (read !== TIMED_OUT && read.kind === 'ok' && read.skipped === 0 && read.triggers.some((t) => t.status === 'active' && matches(t, ticker, stop))) return true;
      } catch {
        // a read that fails proves nothing: the next try
      }
    }
    return false;
  };

  /**
   * Whether the market's position is in the app's subaccount (decision 50's 120a): 'yes' when a read of the subaccount shows it there,
   * 'unknown' after `tries` reads that don't. The feed's word that comes meanwhile (a take's fill reaches the create's answer first, and
   * the reads lag) counts before each read, once: 'yes' for the app's subaccount, 'outside' for another.
   */
  const confirmInSubaccount = async (ticker: string, tries: number): Promise<'yes' | 'outside' | 'unknown'> => {
    for (let i = 0; i < tries; i++) {
      if (stopped) return 'unknown';
      if (i > 0) await sleep(CONFIRM_GAP_MS);
      if (stopped) return 'unknown';
      const hinted = markets.get(ticker);
      const hint = hinted?.placeHint;
      if (hinted !== undefined && hint !== undefined) {
        hinted.placeHint = undefined;
        return hint === 'in' ? 'yes' : 'outside';
      }
      try {
        const account = markets.get(ticker)?.account;
        const read = await within(() => o.reads.positions(), READ_DEADLINE_MS);
        if (read === TIMED_OUT || !Array.isArray(read) || account === undefined) continue;
        // None shown yet: the reads may lag the fill, so the next try.
        if (read.some((p) => p.ticker === ticker && p.position !== 0 && p.subaccount === account)) return 'yes';
      } catch {
        // a read that fails proves nothing: the next try
      }
    }
    return 'unknown';
  };

  const closeNow = (ticker: string, why: CloseWhy): void => {
    log(`perps gateway: the position is closed at once (${why})`);
    quietly(() => o.closeAtOnce(ticker, why), 'perps gateway: the close at once could not be asked for');
  };

  /** A position of the app's outside its subaccount (decision 50's 120a): the page's alert, and a close at once. */
  const outside = (ticker: string): void => {
    log("perps gateway: the position is not in the app's subaccount");
    quietly(() => o.alert('outside-subaccount'), 'perps gateway: the alert could not be raised');
    closeNow(ticker, 'outside-subaccount');
  };

  /**
   * Sets the market's stop in the app's subaccount and confirms it, then confirms the position is there (decision 50's 120a); anything
   * that fails asks for a close at once. A fill the feed found outside the subaccount sets no stop: the alert and the close come at once.
   */
  const setStop = async (ticker: string, stop: PerpStop): Promise<void> => {
    const m = markets.get(ticker);
    if (m === undefined) return; // requestStop sees to it
    /** The alert and the close at once cover the market: a run queued meanwhile (the fill that brought the word) would only set the stop again. */
    const goOutside = (): void => {
      m.again = undefined;
      outside(ticker);
    };
    // The feed's word counts once: this set uses it up, so a later position is read again.
    const hint = m.placeHint;
    m.placeHint = undefined;
    if (hint === 'outside') {
      goOutside();
      return;
    }
    let out: Awaited<ReturnType<typeof o.orders.setCrossExitTrigger>>;
    for (let tries = 1; ; tries++) {
      try {
        out = await o.orders.setCrossExitTrigger(stopRequest(ticker, stop), { subaccount: m.account });
      } catch {
        out = { kind: 'unknown' };
      }
      if (stopped) return;
      // Kalshi's refusal is sent again, STOP_SET_GAP_MS apart (decision 51's 134a); the client's own refusal (status 0) and one a resend
      // can't clear (138a) would only repeat. The error alarm is told once, when the tries end refused: a refusal the next try clears is
      // the fill's race, not a failure.
      if (out.kind !== 'refused' || out.status === 0 || FINAL_STOP_REFUSALS.has(out.code) || tries >= STOP_SET_TRIES) break;
      log('perps gateway: Kalshi refused the stop; it is sent again');
      await sleep(STOP_SET_GAP_MS);
      if (stopped) return;
    }
    if (out.kind === 'refused') {
      if (out.status !== 0) noteAlarm();
      log('perps gateway: Kalshi refused the stop');
      closeNow(ticker, 'stop-refused');
      return;
    }
    if (out.kind === 'unknown') noteAlarm();
    const active = (out.kind === 'set' && out.trigger.status === 'active') || (await stopActive(ticker, stop, CONFIRM_TRIES));
    if (stopped) return;
    if (!active) {
      log('perps gateway: the stop could not be confirmed active');
      closeNow(ticker, 'stop-unconfirmed');
      return;
    }
    log('perps gateway: the stop is active');
    const there = hint === 'in' ? 'yes' : await confirmInSubaccount(ticker, CONFIRM_TRIES);
    if (stopped) return;
    if (there === 'yes') {
      log("perps gateway: the position is in the app's subaccount");
      return;
    }
    if (there === 'unknown') log("perps gateway: the position could not be confirmed in the app's subaccount");
    goOutside();
  };

  /**
   * A fill of an app entry in `ticker`: `set` at an entry's first fill (at once, decision 33), `recheck` at a later one (85a: one read, and
   * the stop set again unless the market's stop is active as sent); `press` at a press's end (decision 52's 144a), as `recheck` with its own
   * line. One at a time per market; what comes meanwhile runs once more after.
   */
  const requestStop = (ticker: string, mode: StopMode): void => {
    if (stopped) return;
    const m = markets.get(ticker);
    if (m === undefined) {
      log('perps gateway: a fill came with no stop known for its market');
      closeNow(ticker, 'stop-unconfirmed');
      return;
    }
    if (m.running) {
      m.again = m.again === 'set' || mode === 'set' ? 'set' : mode;
      return;
    }
    // Decision 52's 157a: the market's entries this run ended with nothing filled, and the app held no stop there before them: none is set.
    const stop = m.stop;
    if (stop === undefined) {
      log('perps gateway: the app holds no stop for the market; none is set');
      return;
    }
    m.running = true;
    settlingCount++;
    // A position that reopened after the feed reported it closed gets its stop set: a lagging read could still show the one that fired.
    const runMode = mode !== 'set' && m.reopened ? 'set' : mode;
    if (runMode === 'set') m.reopened = false;
    const run = async (): Promise<void> => {
      if (runMode !== 'set') {
        if (await stopActive(ticker, stop, 1)) return;
        if (stopped) return;
        log(
          runMode === 'press'
            ? "perps gateway: the market's stop isn't active after a press; setting it again"
            : "perps gateway: the market's stop isn't active after a later fill; setting it again",
        );
      }
      await setStop(ticker, stop);
    };
    void run()
      .catch(() => {
        log('perps gateway: setting the stop failed');
        if (!stopped) closeNow(ticker, 'stop-unconfirmed');
      })
      .finally(() => {
        m.running = false;
        settlingCount--;
        const next = m.again;
        m.again = undefined;
        if (next !== undefined) requestStop(ticker, next);
      });
  };

  /** An entry's first fill: the market's stop goes on at once (decision 33). */
  const firstFill = (e: Entry): void => {
    if (e.protecting || stopped) return;
    e.protecting = true;
    // Decision 52's 158a: found filled after it gave its stop back (its lookups gave up, say), it takes its own again, unless a later entry
    // set another: its fill makes the position the size its stop was judged for.
    const m = markets.get(e.intent.ticker);
    if (e.gaveBack && m !== undefined && m.stop === e.stopBefore) {
      m.stop = e.intent.stop;
      log("perps gateway: an entry that had ended filled; the market's stop is its own again");
    }
    e.gaveBack = false;
    log('perps gateway: an entry filled; setting its stop');
    requestStop(e.intent.ticker, 'set');
  };

  /** A later fill of an entry whose first fill was seen (85a). */
  const laterFill = (e: Entry): void => {
    if (!e.protecting || stopped) return;
    requestStop(e.intent.ticker, 'recheck');
  };

  /**
   * A fill of the app's own of `delta` (87a): the market's known position moves by it (from the entry's judged read when none is known),
   * and entries wait until a positions read shows that size.
   */
  const noteFill = (e: Entry, delta: number): void => {
    const m = markets.get(e.intent.ticker);
    if (m === undefined || !(delta > 0)) return;
    m.known = (m.known ?? e.judgedPosition) + (e.intent.side === 'bid' ? delta : -delta);
    m.need = { size: Math.abs(m.known), untilMs: now() + SETTLE_MAX_MS };
    fillEpoch++;
  };

  /** What a read or the feed says of an entry's order: its fills and what rests. */
  const learn = (e: Entry, fillCount: number, remainingCount: number): void => {
    const before = e.filled;
    if (Number.isSafeInteger(fillCount) && fillCount > e.filled) e.filled = fillCount;
    if (e.filled > before) noteFill(e, e.filled - before);
    if (e.filled > 0) {
      if (!e.protecting) firstFill(e);
      else if (e.filled > before) laterFill(e);
    }
    if (Number.isSafeInteger(remainingCount) && remainingCount >= 0) {
      e.resting = remainingCount;
      e.restingKnown = true;
      if (remainingCount === 0) endEntry(e);
    }
  };

  // ---- the watch (decision 44) and the lookup of an unknown outcome
  const unwatch = (e: Entry): void => {
    if (!e.hasWatch) return;
    e.hasWatch = false;
    try {
      clearTimer(e.watch);
    } catch {
      // a stale watch finds the entry ended
    }
  };

  const watch = (e: Entry): void => {
    if (stopped || e.ended || e.hasWatch) return;
    try {
      e.hasWatch = true;
      e.watch = setTimer(() => {
        e.hasWatch = false;
        void watchOnce(e).finally(() => watch(e));
      }, WATCH_MS);
    } catch {
      e.hasWatch = false;
      log('perps gateway: a resting entry could not be watched');
    }
  };

  /**
   * A read answered "not found" (an ended margin order may read so, unverified): the market's orders are read for its client order ID or
   * order ID; found, it is learned from; not found by either for LOOKUP_TRIES watches in a row, it is no longer counted. Never throws.
   * The read names no subaccount, so it reads every subaccount's orders: the order is found wherever it landed.
   */
  const settleNotFound = async (e: Entry): Promise<void> => {
    try {
      const minTs = Math.max(0, Math.floor(e.sentAtMs / 1000) - 60);
      const read = await within(() => o.orders.getOrders({ ticker: e.intent.ticker, minTs, limit: 1000 }), READ_DEADLINE_MS);
      if (stopped) return;
      if (read !== TIMED_OUT && read.kind === 'ok') {
        const found = read.orders.find((x) => x.clientOrderId === e.key || x.orderId === e.orderId);
        if (found !== undefined) {
          e.notFound = 0;
          learn(e, found.fillCount, found.remainingCount);
          return;
        }
      }
    } catch {
      // the next watch tries again
    }
    e.notFound++;
    if (e.notFound >= LOOKUP_TRIES && !e.ended) {
      endEntry(e);
      log('perps gateway: an entry Kalshi no longer finds is no longer counted');
    }
  };

  const watchOnce = async (e: Entry): Promise<void> => {
    if (stopped || e.ended) return;
    if (e.lookingUp) {
      await lookUp(e);
      return;
    }
    if (e.orderId === undefined) return;
    try {
      const read = await within(() => o.orders.getOrder(e.orderId as string), READ_DEADLINE_MS);
      if (read === TIMED_OUT || stopped) return;
      if (read.kind === 'ok') {
        e.notFound = 0;
        learn(e, read.order.fillCount, read.order.remainingCount);
      } else if (read.kind === 'not-found') await settleNotFound(e);
      if (stopped) return;
      // While the feed stays down, an entry still resting is cancelled again at each watch (decision 44).
      cancelIfFeedDown(e);
      if (e.closedInFlight) void cancelEntry(e, 'closed');
    } catch {
      // the next watch reads again
    }
  };

  /** Finds an entry of unknown outcome by its client order ID among the market's orders; gives up after LOOKUP_TRIES. */
  const lookUp = async (e: Entry): Promise<void> => {
    if (stopped || e.ended) return;
    e.lookups++;
    try {
      const minTs = Math.max(0, Math.floor(e.sentAtMs / 1000) - 60);
      const read = await within(() => o.orders.getOrders({ ticker: e.intent.ticker, minTs, limit: 1000 }), READ_DEADLINE_MS);
      if (read !== TIMED_OUT && read.kind === 'ok') {
        const found = read.orders.find((x) => x.clientOrderId === e.key);
        if (found !== undefined) {
          e.lookingUp = false;
          track(e, found.orderId);
          log('perps gateway: an entry of unknown outcome was found');
          learn(e, found.fillCount, found.remainingCount);
          cancelIfFeedDown(e);
          if (e.closedInFlight) void cancelEntry(e, 'closed');
          return;
        }
      }
    } catch {
      // the next lookup reads again
    }
    if (e.lookups >= LOOKUP_TRIES) {
      e.lookingUp = false;
      e.givenUp = true;
      endEntry(e);
      log('perps gateway: an entry of unknown outcome was not found; it is no longer looked for');
    }
  };

  // ---- an entry
  const checkAndSend = async (given: PerpEntryIntent): Promise<PerpsPlaceResult> => {
    const refuse = (reason: PerpsGatewayRefusal): PerpsPlaceResult => {
      log(`perps gateway: an entry was refused (${reason})`);
      return { kind: 'refused', reason };
    };
    const resting = typeof given === 'object' && given !== null && given.take !== true;
    const first = checkWord(resting);
    if (first !== undefined) return refuse(first);
    if (typeof given !== 'object' || given === null || typeof given.ticker !== 'string') return refuse('bad-intent');
    if (closingIn(given.ticker)) return refuse('closing');
    // The cross stop the app sets is a bracket until step 8 (119a): a trailing stop would be refused after the fill.
    if (typeof given.stop === 'object' && given.stop !== null && given.stop.kind === 'trailing') return refuse('trailing-stop');
    // The app's subaccount, held for this entry: its reads, its create and its stop name it (decision 50).
    const account = subNow();
    if (account === undefined) return refuse('no-subaccount');
    // The entry's own copy, taken before anything is judged: a caller that changes its intent later changes nothing here.
    const intent: PerpEntryIntent = { ...given, stop: (typeof given.stop === 'object' && given.stop !== null ? { ...given.stop } : given.stop) as PerpStop };
    const ticker = intent.ticker;

    // The reads, fresh, each within its deadline.
    let market: PerpMarketView;
    let positions: PerpPosition[];
    let restingOrders: PerpRestingView[];
    let takerRate: string | undefined;
    let dayLoss: number;
    let settledFunds: number | null;
    try {
      const [m, p, r, t, d, f] = await Promise.all([
        within(() => o.reads.market(ticker), READ_DEADLINE_MS),
        within(() => o.reads.positions(), READ_DEADLINE_MS),
        within(() => o.reads.resting(), READ_DEADLINE_MS),
        within(() => o.reads.takerRate(ticker), READ_DEADLINE_MS),
        within(() => o.reads.dayLoss(), READ_DEADLINE_MS),
        within(() => o.reads.settledFunds(), READ_DEADLINE_MS),
      ]);
      if (m === TIMED_OUT || p === TIMED_OUT || r === TIMED_OUT || t === TIMED_OUT || d === TIMED_OUT || f === TIMED_OUT) return refuse('reads-failed');
      if (!Array.isArray(p) || !Array.isArray(r)) return refuse('reads-failed');
      [market, positions, restingOrders, takerRate, dayLoss, settledFunds] = [m, p, r, t, d, f];
    } catch {
      return refuse('reads-failed');
    }
    if (stopped) return refuse('stopped');
    // An add goes only while the position's stop is active (decision 34; a read that skipped one proves nothing).
    if (positions.some((p) => p.ticker === ticker && p.position !== 0)) {
      try {
        const read = await within(() => o.orders.getCrossExitTriggers(ticker, { subaccount: account }), READ_DEADLINE_MS);
        if (read === TIMED_OUT || read.kind !== 'ok' || read.skipped !== 0 || !read.triggers.some((t) => t.ticker === ticker && t.status === 'active' && (t.kind === 'trailing' || t.stopLossPrice !== undefined))) return refuse('no-active-stop');
      } catch {
        return refuse('no-active-stop');
      }
    }

    // After a fill of the app's own (87a): no entry until a positions read shows that market's position at least as large as the app knows
    // it is, for at most SETTLE_MAX_MS (Kalshi's reads lag its writes).
    for (const [t, m] of markets) {
      if (m.need === undefined) continue;
      const shown = Math.abs(positions.filter((p) => p.ticker === t).reduce((sum, p) => sum + p.position, 0));
      if (shown >= m.need.size || now() >= m.need.untilMs) m.need = undefined;
      else return refuse('settling');
    }
    // The read this entry is judged on is the market's known position from now on (87a): later fills of the app's own add to it.
    const judgedMarket = markets.get(ticker);
    if (judgedMarket !== undefined) judgedMarket.known = ownIn(positions, ticker, account).reduce((sum, p) => sum + p.position, 0);
    // A fill of the app's own after this point withdraws the entry at the create's last look (the order client's wait may be long).
    const epoch = fillEpoch;
    // The app's own resting entries count even before Kalshi's read shows them (its reads lag its writes), matched by order ID: one the
    // read doesn't show is added, and one it shows with less resting than the app knows is raised to that (one the read gives no ID for
    // counts twice, the safe side).
    for (const x of byKey.values()) {
      if (x.ended || x.resting <= 0 || x.orderId === undefined) continue;
      const i = restingOrders.findIndex((r) => r.orderId === x.orderId);
      if (i < 0) restingOrders = [...restingOrders, { ticker: x.intent.ticker, side: x.intent.side, price: x.intent.price, remaining: x.resting, orderId: x.orderId }];
      else if (restingOrders[i]!.remaining < x.resting) restingOrders = restingOrders.map((r, j) => (j === i ? { ...r, remaining: x.resting } : r));
    }

    const verdict = judgeEntry(intent, {
      market,
      positions: positions.map((p) => ({ ticker: p.ticker, position: p.position, entryPrice: p.entryPrice, fees: p.fees })),
      resting: restingOrders,
      takerRate,
      dayLoss,
      settledFunds,
    });
    if (!verdict.ok) return refuse(verdict.refused);

    // The looks again, right before the send: the reads took time.
    const again = checkWord(resting) ?? (closingIn(ticker) ? 'closing' : subNow() !== account ? 'no-subaccount' : undefined);
    if (again !== undefined) return refuse(again);
    const group = groupNow();
    if (group === undefined) return refuse('no-order-group');
    const orderKey = newOrderKey();
    const request: MarginOrderRequest = {
      ticker,
      side: intent.side,
      price: intent.price,
      count: intent.count,
      timeInForce: intent.take ? 'immediate_or_cancel' : 'good_till_canceled',
      postOnly: !intent.take,
      reduceOnly: false,
      selfTradePrevention: 'taker_at_cross',
      cancelOrderOnPause: !intent.take,
      clientOrderId: orderKey,
      orderGroupId: group,
      subaccount: account,
    };
    const e: Entry = {
      key: orderKey,
      intent,
      filled: 0,
      resting: 0,
      protecting: false,
      ended: false,
      lookingUp: false,
      lookups: 0,
      watch: undefined,
      hasWatch: false,
      sentAtMs: now(),
      closedInFlight: false,
      restingKnown: false,
      givenUp: false,
      judgedPosition: ownIn(positions, ticker, account).reduce((sum, p) => sum + p.position, 0),
      notFound: 0,
      account,
      stopBefore: markets.get(ticker)?.stop,
      gaveBack: false,
    };
    track(e, undefined);
    // The latest entry sent is the market's stop (86a), adopted before the send: a fill can reach the feed before the create's answer.
    const m = markets.get(ticker);
    if (m === undefined)
      markets.set(ticker, {
        stop: intent.stop,
        running: false,
        again: undefined,
        reopened: false,
        placeHint: undefined,
        need: undefined,
        known: undefined,
        subaccount: undefined,
        account,
        outsideNet: new Map(),
      });
    else {
      m.stop = intent.stop;
      m.account = account;
    }
    let outcome: MarginCreateOutcome;
    try {
      outcome = await o.orders.create(request, {
        mayStillSend: () => checkWord(resting) === undefined && !closingIn(ticker) && groupNow() === group && subNow() === account && fillEpoch === epoch,
      });
    } catch {
      outcome = { kind: 'unknown' };
    }
    if (outcome.kind === 'placed') {
      track(e, outcome.orderId);
      log(intent.take ? 'perps gateway: a take was placed' : 'perps gateway: an entry was placed');
      learn(e, outcome.fillCount, outcome.remainingCount);
      if (!e.ended) watch(e);
      // The feed may have dropped while the create was in flight: an entry the app can't watch doesn't rest (decision 44).
      cancelIfFeedDown(e);
      // Its position may have closed while the create was in flight (85a): a remainder could open it again.
      if (e.closedInFlight) void cancelEntry(e, 'closed');
      return { kind: 'placed', orderKey, orderId: outcome.orderId, filled: e.filled, resting: e.resting };
    }
    if (outcome.kind === 'refused') {
      if (outcome.status !== 0) {
        noteAlarm();
        // The margin group keeper trips on its limit's refusal (decision 52's 150a).
        const code = String(outcome.code);
        quietly(() => o.onRefused?.(code), 'perps gateway: a refusal could not be passed on');
      }
      endEntry(e);
      log(`perps gateway: an entry was not placed (${String(outcome.code)})`);
      return { kind: 'not-placed', orderKey, code: String(outcome.code) };
    }
    noteAlarm();
    e.lookingUp = true;
    log('perps gateway: an entry has an unknown outcome; looking it up');
    void lookUp(e).finally(() => {
      if (!e.ended) watch(e);
    });
    return { kind: 'unknown', orderKey };
  };

  // ---- the feed
  const entryOf = (orderId: unknown, clientOrderId: unknown): Entry | undefined => {
    const byId = typeof orderId === 'string' ? byOrderId.get(orderId) : undefined;
    if (byId !== undefined) return byId;
    const e = typeof clientOrderId === 'string' ? byKey.get(clientOrderId) : undefined;
    if (e !== undefined && typeof orderId === 'string' && orderId.length > 0 && e.orderId === undefined) {
      e.lookingUp = false;
      track(e, orderId);
      // Found after its lookups gave up: watched, counted and protected again; until a read says what rests, entries wait (settling).
      if (e.givenUp) {
        e.givenUp = false;
        e.ended = false;
      }
      watch(e);
      cancelIfFeedDown(e);
      if (e.closedInFlight) void cancelEntry(e, 'closed');
    }
    return e;
  };

  /** Whether the margin feed is down now (a throw counts as down). */
  const feedDown = (): boolean => {
    try {
      return o.feedLive() !== true;
    } catch {
      return true;
    }
  };

  /**
   * Cancels a resting entry: the feed dropped (decision 44), or its market's position closed (85a). The cancel's answer ends nothing by
   * itself: the order is read after it, so a fill the dropping feed missed still gets its stop; a read that can't settle it leaves the
   * entry watched. Never throws.
   */
  const cancelEntry = (e: Entry, why: 'feed' | 'closed' | 'closing'): Promise<void> => {
    const reason = why === 'feed' ? 'the margin feed dropped' : why === 'closed' ? 'its position closed' : 'a close is under way';
    // An entry known only from a feed fill (what rests not read yet) is cancelled too: the read after the cancel settles it.
    if (stopped || e.ended || e.orderId === undefined || (e.restingKnown && e.resting <= 0)) return Promise.resolve();
    const orderId = e.orderId;
    const readAfter = async (): Promise<void> => {
      try {
        const out = await o.orders.cancel(orderId, { priority: 'cancel', subaccount: e.account });
        if (stopped) return;
        log(
          out.kind === 'canceled' || out.kind === 'not-found'
            ? `perps gateway: a resting entry was cancelled (${reason}); reading it`
            : `perps gateway: a resting entry could not be cancelled (${reason}); its watch goes on`,
        );
        const read = await within(() => o.orders.getOrder(orderId), READ_DEADLINE_MS);
        if (stopped || read === TIMED_OUT) return;
        if (read.kind === 'ok') learn(e, read.order.fillCount, read.order.remainingCount);
        else if (read.kind === 'not-found') await settleNotFound(e);
      } catch {
        log(`perps gateway: a resting entry could not be cancelled (${reason}); its watch goes on`);
      }
    };
    return readAfter();
  };

  const cancelIfFeedDown = (e: Entry): void => {
    if (!e.ended && (e.resting > 0 || !e.restingKnown) && feedDown()) void cancelEntry(e, 'feed');
  };

  const cancelResting = (): void => {
    for (const e of [...byKey.values()]) {
      try {
        void cancelEntry(e, 'feed');
      } catch {
        log('perps gateway: a resting entry could not be cancelled (the margin feed dropped); its watch goes on');
      }
    }
  };

  return {
    place(intent) {
      const mine = turn.then(() => checkAndSend(intent));
      turn = mine.then(
        () => undefined,
        () => undefined,
      );
      return mine.catch((): PerpsPlaceResult => {
        log('perps gateway: an entry failed; refused');
        return { kind: 'refused', reason: 'failed' };
      });
    },
    onFill(fill) {
      try {
        if (stopped || typeof fill !== 'object' || fill === null) return;
        const e = entryOf(fill.orderId, fill.clientOrderId);
        if (e !== undefined && Number.isSafeInteger(fill.count) && fill.count > 0) {
          const m = markets.get(e.intent.ticker);
          const wasProtecting = e.protecting;
          // The fill names its subaccount: it confirms the position in the app's subaccount, or not, as a read would (decision 50's 120a).
          if (m !== undefined && Number.isSafeInteger(fill.subaccount)) {
            m.subaccount = fill.subaccount;
            m.placeHint = fill.subaccount === m.account ? 'in' : 'outside';
            // What the app put outside its subaccount (130a): a close there takes at most this.
            const at = fill.subaccount as number;
            if (at !== e.account) m.outsideNet.set(at, (m.outsideNet.get(at) ?? 0) + (e.intent.side === 'bid' ? fill.count : -fill.count));
          }
          // Where the fill landed, in fixed words (the owner's 115b): decision 32's open fact, how an API order opens an isolated position.
          log(`perps gateway: a fill of the app's is on ${marginKindOf(fill.subaccountType)}, in ${subaccountClassOf(fill.subaccount)}`);
          // The feed's position after the fill is the app's known position (87a): it already counts this fill.
          const fed = m !== undefined && Number.isSafeInteger(fill.postPosition);
          if (m !== undefined && fed) {
            m.known = fill.postPosition;
            m.need = fill.postPosition !== 0 ? { size: Math.abs(fill.postPosition), untilMs: now() + SETTLE_MAX_MS } : undefined;
            fillEpoch++;
          }
          if (!e.protecting) {
            if (e.filled === 0) {
              e.filled = fill.count;
              if (!fed) noteFill(e, fill.count);
            }
            firstFill(e);
          } else {
            laterFill(e);
          }
          // A later fill outside the app's subaccount: the stop's run again, so the subaccount check sees it (decision 50's 120a).
          if (wasProtecting && m?.placeHint === 'outside') requestStop(e.intent.ticker, 'set');
        }
        // A fill that leaves the market's position at 0 (its stop fired, say): the app's resting entries there could open it again (85a).
        // Any other fill in a market the app waits on (a stop's partial exit, say): the feed's position is the latest, so the wait follows
        // it down as well as up (87a); an app entry's own fill was counted above.
        // A close order's fill (93a): counted once; where the feed's position can't say it (no subaccount named), it moves the known one.
        const co = e === undefined && typeof fill.clientOrderId === 'string' ? closeOrders.get(fill.clientOrderId) : undefined;
        if (co !== undefined && Number.isSafeInteger(fill.count) && fill.count > 0) {
          co.fed += fill.count;
          const cm = markets.get(co.ticker);
          // Where the app's position is, the feed's own position (below) sets the known one; elsewhere the fill moves it, once.
          const named = cm !== undefined && fill.subaccount === ownAccountOf(cm) && Number.isSafeInteger(fill.postPosition);
          applyClose(co, !named);
          // A close's fill outside the app's subaccount takes back what the app put there (130a), toward 0.
          const at = fill.subaccount;
          const net = cm !== undefined && typeof at === 'number' ? cm.outsideNet.get(at) : undefined;
          if (cm !== undefined && typeof at === 'number' && net !== undefined)
            cm.outsideNet.set(at, net > 0 ? Math.max(0, net - fill.count) : Math.min(0, net + fill.count));
        }
        // Only a fill in the app's own subaccount moves the known position: a hand position on cross in the market is another one.
        if (e === undefined && typeof fill.ticker === 'string' && Number.isSafeInteger(fill.postPosition) && fill.postPosition !== 0) {
          const w = markets.get(fill.ticker);
          const ownAccount = w !== undefined && fill.subaccount === ownAccountOf(w);
          if (w !== undefined && ownAccount) {
            w.known = fill.postPosition;
            if (w.need !== undefined) {
              w.need = { size: Math.abs(fill.postPosition), untilMs: w.need.untilMs };
              fillEpoch++;
            }
          }
          // A system fill that leaves the position open (a stop's partial exit, say): the stop that fired may be ended, so it is set again;
          // where the app holds no stop (157a), nothing is set, as before its entries.
          if (w !== undefined && fill.orderSource === 'system' && ownAccount && w.stop !== undefined) {
            log("perps gateway: a system fill left the position open; setting the market's stop again");
            requestStop(fill.ticker, 'set');
          }
        }
        if (fill.postPosition === 0 && typeof fill.ticker === 'string') {
          // The position closed: nothing to wait for (87a), the next fill's stop is set (not re-checked), and its margin is known anew.
          const closed = markets.get(fill.ticker);
          // A subaccount outside the app's left flat holds nothing of the app's (130a).
          if (closed !== undefined && typeof fill.subaccount === 'number') closed.outsideNet.delete(fill.subaccount);
          if (closed !== undefined) {
            // Only the app's own position closing ends the wait: a hand position on cross closing in the market is another one.
            const own = e !== undefined || co !== undefined || fill.subaccount === ownAccountOf(closed);
            if (own) {
              closed.need = undefined;
              closed.known = 0;
              // The next position is learned anew: its subaccount too.
              closed.subaccount = undefined;
            }
            closed.reopened = true;
            closed.placeHint = undefined;
          }
          for (const x of [...byKey.values()]) {
            // An entry whose lookups gave up is marked too: found later, it is cancelled.
            if (x.intent.ticker !== fill.ticker || (x.ended && !x.givenUp)) continue;
            // An entry whose create is in flight has no order ID yet: it is cancelled once it is placed.
            if (x.orderId === undefined) {
              x.closedInFlight = true;
              continue;
            }
            try {
              void cancelEntry(x, 'closed');
            } catch {
              log('perps gateway: a resting entry could not be cancelled (its position closed); its watch goes on');
            }
          }
        }
      } catch {
        log('perps gateway: a fill could not be handled');
      }
    },
    onOrderUpdate(update) {
      try {
        if (stopped || typeof update !== 'object' || update === null) return;
        const e = entryOf(update.orderId, update.clientOrderId);
        if (e === undefined) return;
        learn(e, update.fillCount, update.remainingCount);
      } catch {
        log('perps gateway: an order update could not be handled');
      }
    },
    async cancelEntriesIn(ticker) {
      try {
        if (stopped) return;
        const mine = [...byKey.values()].filter((x) => x.intent.ticker === ticker && (!x.ended || x.givenUp));
        // One in flight (or still looked up) has no order ID yet: it is cancelled once it is placed or found.
        for (const x of mine) if (x.orderId === undefined) x.closedInFlight = true;
        await Promise.all(mine.filter((x) => x.orderId !== undefined).map((x) => cancelEntry(x, 'closing').catch(() => undefined)));
      } catch {
        log("perps gateway: a close's cancels could not all be made");
      }
    },
    subaccountOf(ticker) {
      try {
        return markets.get(ticker)?.subaccount;
      } catch {
        return undefined;
      }
    },
    knownPosition(ticker) {
      try {
        return markets.get(ticker)?.known;
      } catch {
        return undefined;
      }
    },
    outsideNetOf(ticker, subaccount) {
      return markets.get(ticker)?.outsideNet.get(subaccount) ?? 0;
    },
    noteCloseOrder(ticker, clientOrderId) {
      try {
        if (typeof ticker === 'string' && typeof clientOrderId === 'string' && clientOrderId.length > 0 && !closeOrders.has(clientOrderId)) {
          closeOrders.set(clientOrderId, { ticker, fed: 0, answered: 0, applied: 0 });
        }
      } catch {
        log("perps gateway: a close order couldn't be noted");
      }
    },
    noteCloseFill(clientOrderId, fillCount) {
      try {
        const co = closeOrders.get(clientOrderId);
        if (co === undefined || !Number.isSafeInteger(fillCount) || fillCount <= co.answered) return;
        co.answered = fillCount;
        applyClose(co, true);
      } catch {
        log("perps gateway: a close's fills couldn't be noted");
      }
    },
    onFeedState(live) {
      try {
        if (stopped || live === true) return;
        // Blind until it is back: whatever closed meanwhile isn't known, so each market's next fill sets its stop, and its subaccount is read anew.
        for (const m of markets.values()) {
          m.reopened = true;
          m.placeHint = undefined;
        }
        cancelResting();
      } catch {
        log('perps gateway: the resting entries could not be cancelled');
      }
    },
    afterPress(open) {
      if (stopped) return [];
      // Decision 52's 144a: a margin group's trigger may have taken a position's stop away (unverified), so each open position's is read.
      const tickers = open ?? [...markets.entries()].filter(([, m]) => typeof m.known === 'number' && m.known !== 0).map(([ticker]) => ticker);
      // A market whose entries this run ended with nothing filled, with no stop before them, holds none (157a): it is answered unheld.
      const holds = (t: string): boolean => markets.get(t)?.stop !== undefined;
      const held = tickers.filter(holds);
      if (held.length > 0) log("perps gateway: a press ended; the open positions' stops are read");
      for (const ticker of held) requestStop(ticker, 'press');
      return tickers.filter((t) => !holds(t));
    },
    stop() {
      stopped = true;
      for (const e of byKey.values()) unwatch(e);
    },
  };
}
