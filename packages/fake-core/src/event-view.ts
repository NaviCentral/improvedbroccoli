/**
 * The event view builder (KaDesk's decision 62): a complete `EventLiveView` from a short spec, for a script to hand `core.events.set`. Not money
 * path, never shipped, synthetic data only. Prices are $0.0001 units, quantities 0.01-contract units, as the protocol's.
 *
 * What is computed as the real core computes it (packages/core/src/events/event-rows.ts): `bidSum` and `askSum` (`bookSums` in
 * pricing/fair.ts: the sum of the best YES bids, null unless every market has that side, null with no markets; a market whose status
 * isn't `active` has no bid or ask in the real core's pricing (events/live-pricing.ts), so it makes both sums null) and each row's
 * `weightOfMoney` (the bids' size over the bids' and asks' size, here from the one top level the spec has, null with the book not live
 * or both sides empty). What is filled, not computed: the row's `value` (every figure withheld, as the real core withholds them on an
 * event not proven to cover every outcome: the fair side `not-proven`, the owner's `no-probability` while none is set), `coverage` ('not-proven'), `arbitrage` and `probability` and `distribution` (withheld, `none`, with the
 * words the real core gives an unproven event), and `last` (the bid and ask's midpoint when both are given, else null). A script that
 * needs a proven bracket event, fair probabilities or priced figures passes them in `over` or in a market spec's `probability`,
 * `mine` and `value`.
 *
 * Two things a script should know. The `account` block is a fixed one (the portfolio and the positions read at `FAKE_EVENT_READ_AT`): a
 * script that wants a Refresh note to clear needs `over.account` with a `readAt` newer than the note's request (the page clears the note
 * once the reads' time passes it). And the owner's state (`FakeEvents.ownerState`) does not change the view's `owner` block, which stays
 * `ready` with the `power` method unless `over.owner` says otherwise: a test that wants the grid to show another owner state sets it there.
 *
 * `emptyEventView` is the view the real core pushes before any read has answered (`reading`), after a failed read (`failed`) and for an
 * event Kalshi no longer has (`not-found`).
 */
import type { BasisValues, EventGridMarket, EventLiveView, SideValues } from '@improvedbroccoli/protocol';

/** One market of the view, from a short spec; every field of the protocol's `EventGridMarket` may be set, and the rest take plain defaults. */
export interface EventMarketSpec extends Partial<EventGridMarket> {
  ticker: string;
}

const OPEN_TS = 1_700_000_000;
const CLOSE_TS = 4_000_000_000;
const DEFAULT_YES_BID = 4700;
const DEFAULT_YES_ASK = 5100;
const DEFAULT_QTY = 1000;
/** The fake's `readAt`, a fixed Unix second so a view built twice is the same. */
export const FAKE_EVENT_READ_AT = 1_700_000_000;

/** The fake's portfolio value, money units ($0.000001): $100. */
const FAKE_PORTFOLIO_VALUE = 100_000_000;

const withheldSide = (reason: 'not-proven' | 'no-probability'): SideValues => ({ probability: null, ev: { kind: 'withheld', reason }, kelly: { kind: 'withheld', reason } });
const basis = (reason: 'not-proven' | 'no-probability'): BasisValues => ({ yes: withheldSide(reason), no: withheldSide(reason) });
/** As the real core withholds them on an unproven event: the fair side for the event's coverage, the owner's for want of a value. */
const noValue = (): EventGridMarket['value'] => ({ fair: basis('not-proven'), mine: basis('no-probability') });

/** event-rows.ts `weightOfMoney` for a book of one level a side. */
function weightOf(book: EventGridMarket['book'], bidQty: number | null, askQty: number | null): number | null {
  if (book !== 'live') return null;
  const b = bidQty ?? 0;
  const a = askQty ?? 0;
  return b + a === 0 ? null : b / (b + a);
}

/** One row of the grid, with every field filled. */
export function eventMarket(spec: EventMarketSpec): EventGridMarket {
  const yesBid = spec.yesBid === undefined ? DEFAULT_YES_BID : spec.yesBid;
  const yesAsk = spec.yesAsk === undefined ? DEFAULT_YES_ASK : spec.yesAsk;
  const yesBidQty = spec.yesBidQty === undefined ? (yesBid === null ? null : DEFAULT_QTY) : spec.yesBidQty;
  const yesAskQty = spec.yesAskQty === undefined ? (yesAsk === null ? null : DEFAULT_QTY) : spec.yesAskQty;
  const book = spec.book ?? 'live';
  return {
    ticker: spec.ticker,
    label: spec.label ?? `Outcome ${spec.ticker}`,
    status: spec.status ?? 'active',
    result: spec.result === undefined ? null : spec.result,
    openTs: spec.openTs === undefined ? OPEN_TS : spec.openTs,
    closeTs: spec.closeTs === undefined ? CLOSE_TS : spec.closeTs,
    yesBid,
    yesBidQty,
    yesAsk,
    yesAskQty,
    last: spec.last === undefined ? (yesBid !== null && yesAsk !== null ? Math.round((yesBid + yesAsk) / 2) : null) : spec.last,
    volume: spec.volume === undefined ? 100_000 : spec.volume,
    openInterest: spec.openInterest === undefined ? 50_000 : spec.openInterest,
    book,
    weightOfMoney: spec.weightOfMoney === undefined ? weightOf(book, yesBidQty, yesAskQty) : spec.weightOfMoney,
    netTakerFlow: spec.netTakerFlow ?? 0,
    payout: spec.payout ?? 'one-dollar',
    probability: spec.probability === undefined ? null : spec.probability,
    mine: spec.mine === undefined ? null : spec.mine,
    value: spec.value ?? noValue(),
    strikeLo: spec.strikeLo === undefined ? null : spec.strikeLo,
    strikeHi: spec.strikeHi === undefined ? null : spec.strikeHi,
  };
}

/** bookSums (pricing/fair.ts): null unless every market has the side; null with no markets. */
function sumOf(values: Array<number | null>): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) {
    if (v === null) return null;
    sum += v;
  }
  return sum;
}

/** The fixed account block (the portfolio and the positions read, the settings read, the bankroll from the portfolio) and the owner block. */
const fakeAccount = (): EventLiveView['account'] => ({
  portfolio: { state: 'read', value: FAKE_PORTFOLIO_VALUE, readAt: FAKE_EVENT_READ_AT },
  positions: { state: 'read', holdsAny: false, readAt: FAKE_EVENT_READ_AT },
  settings: 'read',
  bankroll: { source: 'portfolio', value: FAKE_PORTFOLIO_VALUE },
});
const fakeOwner = (): EventLiveView['owner'] => ({ state: 'ready', method: 'power' });

/**
 * The view before any read has answered, as the real core's `emptyView` (events/event-rows.ts) gives it and as its first push on a
 * subscription is: no title, no rows, nothing proven or priced, every reason `no-fresh-event-read`. `state` is `reading` (the first
 * push), `failed` or `not-found`.
 */
export function emptyEventView(eventTicker: string, state: 'reading' | 'failed' | 'not-found'): EventLiveView {
  return {
    eventTicker,
    state,
    title: null,
    subTitle: null,
    seriesTicker: null,
    category: null,
    mutuallyExclusive: null,
    readAt: null,
    flowWindowSec: 0,
    markets: [],
    bidSum: null,
    askSum: null,
    coverage: { kind: 'not-proven', reason: 'no-fresh-event-read' },
    arbitrage: { kind: 'withheld', reason: 'no-fresh-event-read' },
    probability: { kind: 'none', reason: 'no-fresh-event-read' },
    distribution: { kind: 'none', reason: 'no-fresh-event-read' },
    owner: fakeOwner(),
    account: fakeAccount(),
  };
}

/**
 * A complete view: `state: 'ready'`, the title `Fake event ${eventTicker}`, `readAt` fixed, the markets built by `eventMarket`, `bidSum`
 * and `askSum` from them. `over` replaces any field (the sums too, if a script wants a sum that isn't the markets').
 */
export function eventView(eventTicker: string, markets: EventMarketSpec[], over: Partial<EventLiveView> = {}): EventLiveView {
  const rows = markets.map(eventMarket);
  return {
    eventTicker,
    state: 'ready',
    title: `Fake event ${eventTicker}`,
    subTitle: null,
    seriesTicker: null,
    category: 'Fake',
    // The real core gives a boolean on a ready view; the coverage's own reason below (`not-mutually-exclusive`) means false.
    mutuallyExclusive: false,
    readAt: FAKE_EVENT_READ_AT,
    flowWindowSec: 0,
    markets: rows,
    bidSum: sumOf(rows.map((r) => (r.status === 'active' ? r.yesBid : null))),
    askSum: sumOf(rows.map((r) => (r.status === 'active' ? r.yesAsk : null))),
    coverage: { kind: 'not-proven', reason: 'not-mutually-exclusive' },
    arbitrage: { kind: 'withheld', reason: 'not-proven' },
    probability: { kind: 'none', reason: 'not-mutually-exclusive' },
    distribution: { kind: 'none', reason: 'not-mutually-exclusive' },
    owner: fakeOwner(),
    account: fakeAccount(),
    ...over,
  };
}
