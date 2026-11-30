/**
 * The track record's snapshot, built from one fresh REST read of an event.
 * Pure: the read, the clock and the pricing's other inputs all come in, so every rule here is table-tested. The snapshot service
 * decides when to read and what to store.
 *
 * **No second copy of the pricing rules.** The proof, the fair probabilities (power method), the threshold ladder and the bins
 * all come from `buildEventView`, the function the event grid uses, so a snapshot and the grid can never disagree about which
 * event is proven or which price feeds a probability. The only thing built here is the read's stand-in for the live feed: a
 * synthetic book per market made of Kalshi's YES bid and ask in the read (`bookOf`), which `buildEventView` takes the way it
 * takes a live one. The empty-side rule (`bidOf`, `askOf`) is the ladder's own, imported, so the two can't drift apart.
 */
import type { LiveBook, LiveQuote, TrackSnapshot, TrackSnapshotMarket } from '@improvedbroccoli/protocol';
import { buildEventView, DEFAULT_VALUE_SETTINGS, NO_KEY_ACCOUNT } from '../events/event-rows';
import { askOf, bidOf } from '../events/ladder-reads';
import { NO_LIVE, type HeldLive } from '../events/live-pricing';
import type { EventMarket } from '../kalshi/types';
import type { EventViewReads, PastResults } from '../pricing/reads';
import type { Resolutions } from '../pricing/resolutions';

/**
 * An event view's reads where the event itself was read. A failed event read has nothing to snapshot, so the caller makes a
 * not-observed snapshot instead (`notObservedSnapshot`); asking for one here is a compile error, not a runtime surprise.
 */
export type SuccessfulEventRead = Omit<EventViewReads, 'event'> & { event: Extract<EventViewReads['event'], { kind: 'read' }> };

/**
 * What the proof needs that no REST read of the event carries. Both are the caller's to supply, since neither is "live": the
 * resolutions file is bundled with the core, and the series' past results are read once per series (`readPastResults`), not once
 * per snapshot. Without them no event can be proven (no resolution, or no past results), so they are required, not optional: a
 * caller that forgot them would quietly record every event as unproven.
 */
export interface SnapshotPricingInputs {
  resolutions: Resolutions;
  /** The series' past results; null when they couldn't be read, which leaves a bracket event unproven (`past-results`). */
  pastResults: PastResults | null;
}

export interface SnapshotContext {
  eventTicker: string;
  seriesTicker: string;
  /** Seconds before the close. */
  horizonSec: number;
  /** The close the horizon was measured from: the earliest close among the event's markets, Unix seconds. */
  closeTs: number;
  /** When the snapshot was taken, Unix seconds. It is also the clock the pricing's freshness gates use, as the read is moments old. */
  takenTs: number;
  /** When the read was asked for, Unix milliseconds. */
  requestedAtMs: number;
}

/**
 * The read's stand-in for the live feed's book: the YES bid and ask the read gave, with a placeholder as an empty side. The book is
 * marked in sync, reliable and available because the read is a single fresh answer with nothing to go stale. The sizes are the
 * read's top-of-book sizes, which only the grid's display uses; no price depends on them.
 */
function bookOf(m: EventMarket): LiveBook {
  const bid = bidOf(m.yesBid);
  const ask = askOf(m.yesAsk);
  return {
    bids: bid === null ? [] : [{ price: bid, qty: m.yesBidSize ?? 0 }],
    asks: ask === null ? [] : [{ price: ask, qty: m.yesAskSize ?? 0 }],
    synced: true,
    reliable: true,
    unavailable: false,
  };
}

/**
 * What the live feed would have held for this market: its book, and no last trade. The grid takes the last trade from the feed only,
 * because the feed is newer than a read, and a snapshot is held to the same rule so that it can't price from a number
 * the grid wouldn't use. The read's `last_price` is therefore not passed, and a market whose spread is wider than the
 * threshold has no reference price: the snapshot records its quotes and no probabilities, as the grid would.
 */
function heldOf(m: EventMarket): HeldLive {
  const quote: LiveQuote = { last: null, yesBid: m.yesBid, yesAsk: m.yesAsk, volume: m.volume, openInterest: m.openInterest, ts: null };
  return { ...NO_LIVE, quote, book: bookOf(m) };
}

/**
 * A version 1 snapshot from one REST read of the event.
 *
 * - **`power`:** the event is proven to cover every outcome, so each market carries its fair probability by the power method and
 *   the distribution is the bracket bins.
 * - **`reference`:** a threshold ladder (not proven, but one-sided strikes in one direction): each market carries its reference
 *   price, with no margin removed, and the distribution is the ladder's bins.
 * - **`quotes`:** neither, or the pricing core withheld the numbers (a market with no usable price, a skipped market, rows too
 *   old, ...): no probabilities and no distribution. The proof's own result is recorded either way, so the record says why.
 *
 * **A withheld result still records the quotes.** Every market's strike bounds and YES bid and ask come from the read whatever
 * the pricing said, so a snapshot of an unprovable event is still worth scoring from its prices, and the reason it has no
 * probability is its proof. A bid or ask Kalshi gave as a placeholder is null.
 *
 * A pricing error (a programming error in the core) fails the snapshot: `buildEventView` would turn the fair and threshold calls'
 * errors into a withheld result, so an `onError` throws them out instead, and the caller's retry takes the snapshot again rather
 * than recording a quotes-only one that looks normal.
 */
export function buildSnapshot(read: SuccessfulEventRead, ctx: SnapshotContext, inputs: SnapshotPricingInputs): TrackSnapshot {
  const view = buildEventView({
    eventTicker: ctx.eventTicker,
    state: 'ready',
    reads: read,
    held: new Map(read.event.value.markets.map((m) => [m.ticker, heldOf(m)])),
    // No hub: the strikes are the read's own, and none is marked unreadable (a fresh read carries no marks).
    infos: new Map(),
    flows: new Map(),
    flowWindowSec: 0,
    feeUpdates: [],
    resolutions: inputs.resolutions,
    pastResults: inputs.pastResults,
    createdTickers: [],
    sessionChanged: false,
    // The track record always uses the power method, whatever the owner chose for the event in the grid, and none of the owner's
    // probabilities: a record that mixed methods couldn't be compared over time.
    method: 'power',
    owner: { state: 'ready', method: 'power', values: new Map() },
    // The default settings too, and no account: a snapshot carries no value figures, only the probabilities.
    valueSettings: DEFAULT_VALUE_SETTINGS,
    // The defaults on purpose, so they count as read.
    settingsRead: true,
    account: NO_KEY_ACCOUNT,
    now: ctx.takenTs,
    // A pricing throw is a programming error. Left to `buildEventView`'s own answer it would record a normal-looking quotes snapshot
    // for an event that should have had probabilities, and a record can't be taken again; thrown, the attempt fails and is retried.
    // The arbitrage flag isn't used here, so its error is left alone.
    onError: (what, err) => {
      if (what === 'fair probabilities' || what === 'threshold ladder') throw err;
    },
  });

  const markets: TrackSnapshotMarket[] = view.markets.map((m) => ({
    ticker: m.ticker,
    strikeLo: m.strikeLo,
    strikeHi: m.strikeHi,
    yesBid: m.yesBid,
    yesAsk: m.yesAsk,
    probability: m.probability,
  }));

  return {
    v: 1,
    eventTicker: ctx.eventTicker,
    seriesTicker: ctx.seriesTicker,
    horizonSec: ctx.horizonSec,
    closeTs: ctx.closeTs,
    takenTs: ctx.takenTs,
    requestedAtMs: ctx.requestedAtMs,
    observed: true,
    notObservedReason: null,
    proof: view.coverage,
    method: view.probability.kind === 'fair' ? 'power' : view.probability.kind === 'reference' ? 'reference' : 'quotes',
    markets,
    distribution: view.distribution.kind === 'value' ? view.distribution.bins : null,
  };
}

/**
 * A horizon that wasn't observed: improvedbroccoli was closed at the time (`closed`), or the read failed
 * through the horizon's 10 seconds (`read-failed`). Nothing was seen, so it holds no proof, method, markets or distribution, and no
 * request time.
 */
export function notObservedSnapshot(ctx: {
  eventTicker: string;
  seriesTicker: string;
  horizonSec: number;
  closeTs: number;
  takenTs: number;
  reason: 'closed' | 'read-failed';
}): TrackSnapshot {
  return {
    v: 1,
    eventTicker: ctx.eventTicker,
    seriesTicker: ctx.seriesTicker,
    horizonSec: ctx.horizonSec,
    closeTs: ctx.closeTs,
    takenTs: ctx.takenTs,
    requestedAtMs: null,
    observed: false,
    notObservedReason: ctx.reason,
    proof: null,
    method: null,
    markets: [],
    distribution: null,
  };
}
