/**
 * Adapters from what the event view has (the opening reads and the hub's live values) to the core's inputs, so the
 * event view doesn't derive them again. Pure: the clock is passed in.
 *
 * The rules they keep, which are the core's "unreadable is never absent" at the seams:
 * - **A read that failed, or wasn't made, is `null`,** never an empty list or a missing market: the fee is then unknown and the
 *   proof has no fresh event read.
 * - **The hub's live strikes lie over each fresh row,** and its unreadable marks go along as `unreadable`, so a field the hub
 *   couldn't read stays unknown whatever value the row holds.
 *
 * Order for an event view, on each fresh event read (`view.event.kind === 'read'`):
 *   1. `noteEventRead(hub, view.event)`: the hub drops the live values older than the request and clears the marks the read
 *      supplied readable;
 *   2. take `hub.marketInfo(ticker)` for each market (after step 1, so the cleared values aren't merged back);
 *   3. `proofInputFrom` and `feeInputsFrom`.
 */
import type { EventFeeChange, EventMarket, SeriesFeeChange } from '../kalshi/types';
import type { LiveMarketInfo } from '../live/hub';
import type { ProofEventRead, ProofInput, ProofMarket } from './coverage';
import type { FeeChangeList, FeeInputs, LiveFeeUpdate } from './fees';
import type { EventViewReads, Fetched, PastResults } from './reads';
import { readableFields } from './readable';
import type { PayoutResult, Read } from './types';
import type { Resolutions } from './resolutions';

/** The part of `LiveHub` that `noteEventRead` calls, so a test can pass a fake. */
export interface FreshReadSink {
  noteFreshRead(ticker: string, readable: readonly string[], requestedAtMs: number, times?: { openTs: number | null; closeTs: number | null }): void;
}

/**
 * Tells the hub about a fresh event read: for each market, the fields that came back readable (`readableFields`), with the
 * request time in milliseconds and the row's open and close times. A read that failed tells it nothing (marks stay, and the live values stay). Returns the
 * tickers it told the hub about.
 */
export function noteEventRead(hub: FreshReadSink, event: Fetched<{ markets: readonly EventMarket[] }>): string[] {
  if (event.kind !== 'read') return [];
  // The row's own open and close times go along: the hub always holds them, and they replace a message's older ones.
  for (const m of event.value.markets) hub.noteFreshRead(m.ticker, readableFields(m), event.requestedAtMs, { openTs: m.openTs, closeTs: m.closeTs });
  return event.value.markets.map((m) => m.ticker);
}

/**
 * A fresh market with the hub's live values on top: each strike field, the tick bands and the price level structure the hub
 * holds replace the row's (a null live value means no message gave one, so the row's stands). The result is what the $1 test
 * (`payoutTest(merged, info.unreadable)`) and the bounds read. Marks aren't applied here: they ride along as `unreadable`.
 */
export function mergeLiveInfo(market: EventMarket, info: LiveMarketInfo | undefined): EventMarket {
  if (info === undefined) return market;
  const s = info.strikes;
  return {
    ...market,
    strikeType: s.strikeType ?? market.strikeType,
    floorStrike: s.floorStrike ?? market.floorStrike,
    capStrike: s.capStrike ?? market.capStrike,
    customStrike: s.customStrike ?? market.customStrike,
    priceRanges: info.priceRanges ?? market.priceRanges,
    priceLevelStructure: info.priceLevelStructure ?? market.priceLevelStructure,
  };
}

/** A fee-change list as the fee code takes it, dated like the read; null when the read failed or wasn't made. */
function listOf<T>(fetched: Fetched<T[] & { skipped: number }> | null): Read<FeeChangeList<T>> | null {
  if (fetched === null || fetched.kind !== 'read') return null;
  return { value: { changes: [...fetched.value], skipped: fetched.value.skipped }, readAt: fetched.readAt };
}

/**
 * The fee code's inputs from the event view's opening reads and the live fee updates (`LiveFeeUpdate`, in the order received,
 * each stamped with the core's clock when it arrived). A read that failed is null, so `resolveFee` says the fee is unknown
 * (or the event or series, for those rows) and never reads a failed list as "no changes".
 */
export function feeInputsFrom(view: EventViewReads, liveUpdates: readonly LiveFeeUpdate[], now: number): FeeInputs {
  const event = view.event.kind === 'read' ? { value: view.event.value.event, readAt: view.event.readAt } : null;
  const series = view.series !== null && view.series.kind === 'read' ? { value: view.series.value, readAt: view.series.readAt } : null;
  return {
    now,
    event,
    series,
    eventFeeChanges: listOf<EventFeeChange>(view.eventFeeChanges),
    seriesFeeChanges: listOf<SeriesFeeChange>(view.seriesFeeChanges),
    updates: liveUpdates,
  };
}

/** The strike fields the proof reads, from a fresh market and the hub's values for it. */
function proofMarketOf(market: EventMarket, info: LiveMarketInfo | undefined): ProofMarket {
  const merged = mergeLiveInfo(market, info);
  return {
    ticker: merged.ticker,
    strikeType: merged.strikeType,
    floorStrike: merged.floorStrike,
    capStrike: merged.capStrike,
    unreadable: info === undefined ? [] : [...info.unreadable],
    isProvisional: market.isProvisional,
  };
}

/**
 * The coverage proof's input. The event read and the series row come from the opening reads: a failed or missing read is null,
 * which the proof answers with "no fresh event read" or "event or series unknown". Each market's strikes are the row's with the
 * hub's live strikes on top (`hubInfoByTicker`), and the hub's marks go along as `unreadable`; `isProvisional` is the event read's.
 * `payouts` are the $1 test's results on the same merged strikes (`payoutTest(mergeLiveInfo(m, info), info?.unreadable ?? [])`);
 * `pastResults` is null when they haven't been read.
 */
export function proofInputFrom(
  view: EventViewReads,
  hubInfoByTicker: ReadonlyMap<string, LiveMarketInfo>,
  payouts: ReadonlyMap<string, PayoutResult>,
  resolutions: Resolutions,
  pastResults: PastResults | null,
  createdTickers: readonly string[],
  sessionChanged: boolean,
  now: number,
): ProofInput {
  let eventRead: Read<ProofEventRead> | null = null;
  if (view.event.kind === 'read') {
    const { event, markets, skipped } = view.event.value;
    eventRead = {
      value: {
        event: { mutuallyExclusive: event.mutuallyExclusive, seriesTicker: event.seriesTicker },
        markets: markets.map((m) => proofMarketOf(m, hubInfoByTicker.get(m.ticker))),
        skipped,
      },
      readAt: view.event.readAt,
    };
  }
  const series = view.series !== null && view.series.kind === 'read' ? { value: { ticker: view.series.value.ticker }, readAt: view.series.readAt } : null;
  return { now, eventRead, series, payouts, resolutions, pastResults, createdTickers, sessionChanged };
}
