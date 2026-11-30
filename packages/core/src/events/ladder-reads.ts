/**
 * The reads behind the event ladder panel: a series' next events, and an event's probability history.
 *
 * Both answer a page request on the data channel, so each one checks its `AbortSignal` between calls to the client and hands it to each call, which cuts its request in flight and does not
 * retry (a stopped read gives up its place in the rate limiter's queue and cuts its request in flight; only a retry's backoff sleep, already started, is waited out before it rejects), and a failed read fails the
 * whole request (the panel asks again at its next refresh; a half answer would show a ladder with a column missing). What reaches
 * the page is our own shape, in $0.0001 units for prices and a 0 to 1 number for a probability; nothing Kalshi wrote travels on
 * as text but the titles it gave the events and markets.
 */
import {
  MAX_EVENT_HISTORY_SLOTS,
  MAX_NEXT_EVENTS,
  ladderMid,
  type EventHistoryMarket,
  type EventHistoryPeriod,
  type EventHistoryPoint,
  type NextEvent,
  type NextEventMarket,
} from '@improvedbroccoli/protocol';
import { askOf, bidOf } from '../kalshi/quote-sides';
import type { Priority } from '../kalshi/rate-limiter';
import type { EventWithMarkets } from '../kalshi/types';
import { strikeEnds } from '../pricing/bins';
import { seriesEvents, wholeEventsSkipped, type SeriesEventsRead } from './series-events';

/**
 * How many events each of the two list reads asks for: without a cap a 15-minute series returns its 48 listed events.
 * One more than the most the page can ask for, so that the event in view, if a read lists it, still leaves a full answer.
 */
export const NEXT_EVENTS_READ_LIMIT = MAX_NEXT_EVENTS + 1;
/** Kalshi stops an event's candles above this many periods times markets (research notes, "Event candles"; changelog 2025-09-15). */
export const EVENT_CANDLE_CAP = 5000;

/** One dollar in $0.0001 units, to turn a mid into a 0 to 1 number. */
const ONE_DOLLAR = 10_000;

/** The bar of an event's candles that the ladder reads: its end and the YES bid and ask at the close, in $0.0001 units. */
export interface LadderCandleBar {
  endTs: number;
  yesBidClose: number | null;
  yesAskClose: number | null;
}

/** The client methods the ladder uses (`KalshiPublicClient` has them), so tests can pass a fake. */
export interface LadderClient {
  eventsWithMarkets(
    q: { seriesTicker: string; status: 'unopened' | 'open'; limit: number; minCloseTs?: number },
    priority?: Priority,
    signal?: AbortSignal,
  ): Promise<{ events: EventWithMarkets[]; skipped: number }>;
  eventCandles(
    seriesTicker: string,
    eventTicker: string,
    q: { periodMinutes: 1 | 60 | 1440; startTs: number; endTs: number },
    priority?: Priority,
    signal?: AbortSignal,
  ): Promise<{ markets: { ticker: string; bars: LadderCandleBar[] }[]; adjustedEndTs: number | null; incomplete?: boolean }>;
}

/** What the data channel needs of the ladder's reads. Both stop with an AbortError when the signal fires. */
export interface LadderReadsService {
  nextEvents(seriesTicker: string, excludeEventTicker: string | null, afterTs: number | null, limit: number, signal: AbortSignal): Promise<NextEventsRead>;
  eventHistory(seriesTicker: string, eventTicker: string, periodMinutes: EventHistoryPeriod, fromTs: number, toTs: number, signal: AbortSignal): Promise<EventHistoryRead>;
  /** A series' open and upcoming events, for the series panel (Kenning's decision 63). Optional so that older fakes of the service still fit. */
  seriesEvents?(seriesTicker: string, signal: AbortSignal): Promise<SeriesEventsRead>;
}

/**
 * The next events, and how many whole events Kalshi listed that couldn't be read, summed over both list reads. It leaves
 * out each event's unreadable markets (those are on the event) and the event in view's. An unreadable event that has no ticker to match
 * is counted once per read, so one that both reads list counts twice: a rare overcount, which only makes the warning more careful.
 */
export interface NextEventsRead {
  events: NextEvent[];
  skipped: number;
}

/** The history, and whether any bar couldn't be read or the answer couldn't be told whole, so the lines may have holes. */
export interface EventHistoryRead {
  markets: EventHistoryMarket[];
  incomplete: boolean;
}

export function createLadderReads(client: LadderClient, priority?: Priority): LadderReadsService {
  return {
    nextEvents: (seriesTicker, excludeEventTicker, afterTs, limit, signal) => nextEvents(client, priority, seriesTicker, excludeEventTicker, afterTs, limit, signal),
    eventHistory: (seriesTicker, eventTicker, periodMinutes, fromTs, toTs, signal) =>
      eventHistory(client, priority, seriesTicker, eventTicker, periodMinutes, fromTs, toTs, signal),
    seriesEvents: (seriesTicker, signal) => seriesEvents(client, priority, seriesTicker, signal),
  };
}

/** The earliest close among an event's markets, or null when none has one: an event closes when its first market does. */
function closeOf(e: EventWithMarkets): number | null {
  let close: number | null = null;
  for (const m of e.markets) if (m.closeTs !== null && (close === null || m.closeTs < close)) close = m.closeTs;
  return close;
}

/**
 * A quote side as the page should see it: the rule is in `kalshi/quote-sides.ts`, shared with the live bars, and
 * re-exported so the track record's snapshot reads a side by it.
 */
export { askOf, bidOf };

function nextEventOf(e: EventWithMarkets, listed: 'unopened' | 'open'): NextEvent {
  const markets: NextEventMarket[] = e.markets.map((m) => {
    // A fresh read carries no unreadable marks (those come from the live feed), so the bounds are read from the fields alone.
    const ends = strikeEnds({ strikeType: m.strikeType, floorStrike: m.floorStrike, capStrike: m.capStrike, unreadable: [] });
    return { ticker: m.ticker, label: m.yesSubTitle, status: m.status, yesBid: bidOf(m.yesBid), yesAsk: askOf(m.yesAsk), strikeLo: ends.lo, strikeHi: ends.hi };
  });
  return {
    eventTicker: e.event.eventTicker,
    title: e.event.title || null,
    subTitle: e.event.subTitle || null,
    listed,
    closeTs: closeOf(e),
    markets,
    skipped: e.skipped,
  };
}

/**
 * A series' next events: the not-yet-open and the open events, each read capped at 4, merged, without the event in view, the earliest
 * closing first (a null close last, then by ticker so the order never depends on Kalshi's), at most `limit` of them.
 *
 * `afterTs` is the event in view's close: when it is given, Kalshi is asked only for events with a market closing after it
 * (`min_close_ts`), so that "next" means after the event in view, not the earliest of the series. The event in view is
 * still left out by its ticker, as Kalshi's filter is by market close and the event in view may have a later-closing market.
 * `skipped` is the number of whole events the two reads couldn't read, summed, so the page can say the list may be short.
 *
 * Kalshi lists an event as open from its first market's opening, so for a moment an event may come in both reads: the open one is kept,
 * as it has the live quotes. Both reads are made together; if either fails the request fails.
 */
export async function nextEvents(
  client: LadderClient,
  priority: Priority | undefined,
  seriesTicker: string,
  excludeEventTicker: string | null,
  afterTs: number | null,
  limit: number,
  signal: AbortSignal,
): Promise<NextEventsRead> {
  signal.throwIfAborted();
  const query = (status: 'unopened' | 'open') => ({ seriesTicker, status, limit: NEXT_EVENTS_READ_LIMIT, ...(afterTs === null ? {} : { minCloseTs: afterTs }) });
  const [unopened, open] = await Promise.all([
    client.eventsWithMarkets(query('unopened'), priority, signal),
    client.eventsWithMarkets(query('open'), priority, signal),
  ]);
  signal.throwIfAborted();
  const byTicker = new Map<string, NextEvent>();
  // The unopened read goes first, so that an event in both is replaced by its open entry.
  for (const [listed, read] of [['unopened', unopened], ['open', open]] as const) {
    for (const e of read.events) {
      if (e.event.eventTicker === excludeEventTicker) continue;
      byTicker.set(e.event.eventTicker, nextEventOf(e, listed));
    }
  }
  const byClose = (a: NextEvent, b: NextEvent): number => {
    if (a.closeTs !== b.closeTs) {
      if (a.closeTs === null) return 1;
      if (b.closeTs === null) return -1;
      return a.closeTs - b.closeTs;
    }
    return a.eventTicker < b.eventTicker ? -1 : a.eventTicker > b.eventTicker ? 1 : 0;
  };
  return { events: [...byTicker.values()].sort(byClose).slice(0, limit), skipped: wholeEventsSkipped(unopened) + wholeEventsSkipped(open) };
}

/**
 * An event's probability history: each market's mid, one point per `periodMinutes` slot of [fromTs, toTs), oldest first.
 *
 * The grid: slot k (from 0) runs from `fromTs + k * period` to the next slot's start, and its point's `ts` is the slot's END. Kalshi
 * stamps a bar by its end and covers (end - period, end], so the bar belongs to the slot whose end is the first at or after the bar's
 * own end; of several bars in one slot (a `fromTs` off the period's grid) the latest wins. A bar ending at or before `fromTs`, or after
 * the last slot's end, is outside the range and ignored.
 *
 * A mid is (bid + ask) / 2 of the bar's closing quotes; a crossed bar (bid above ask) has none. A bar with one side empty (a closing
 * bid of $0, an ask of $1 or $0, or none) has one only when its side pins the price (`midOf`, the owner's rule of 2026-11-22): a lone bid
 * at 90% or more reads as halfway between the bid and 100%, a lone ask at 10% or less as half the ask; any other one-sided bar has none
 * (a lone 99% ask is not a 49.5% price). A slot with no bar with a mid (Kalshi sends no bar for a quiet period) carries the last mid
 * forward, and is null before the first one: a probability is only drawn once there has been one.
 *
 * Kalshi's cap: a request stops early above 5,000 periods times markets, and returns the OLDEST part with `adjustedEndTs` at the last end
 * it covered (research notes, "Event candles"). The panel wants the newest part, which an old part cannot stand in for, and the number
 * of markets is known only from an answer. So the first request asks for the whole range, and if it was cut short, the answer's market
 * count says how many slots one request can hold; the range is then asked again as just its newest slots, one fewer than the cap allows
 * so that the inclusive start bar cannot tip it over, and only those slots are returned (a shorter history, still ending now).
 *
 * `incomplete` is true when Kalshi marked a read as missing bars, or when the answer used still stops before the last slot (the
 * second read cut again, or a cut that cannot be asked about again), so that the page knows the lines may have holes.
 */
export async function eventHistory(
  client: LadderClient,
  priority: Priority | undefined,
  seriesTicker: string,
  eventTicker: string,
  periodMinutes: EventHistoryPeriod,
  fromTs: number,
  toTs: number,
  signal: AbortSignal,
): Promise<EventHistoryRead> {
  const period = periodMinutes * 60;
  const slots = Math.ceil((toTs - fromTs) / period);
  if (!Number.isInteger(fromTs) || !Number.isInteger(toTs) || slots < 1 || slots > MAX_EVENT_HISTORY_SLOTS) throw new RangeError('event history: bad range');
  const endOfSlot = (k: number): number => fromTs + (k + 1) * period;
  const lastEnd = endOfSlot(slots - 1);
  // The history starts at `fromTs + 1`, so the last mid from before the window is never read: a market with no bar in the window
  // (Kalshi sends none for a quiet period) shows null across the whole range although it is quoted. That is accepted.
  const query = (firstSlot: number) => ({ periodMinutes, startTs: fromTs + firstSlot * period + 1, endTs: lastEnd });

  signal.throwIfAborted();
  let firstSlot = 0;
  let read = await client.eventCandles(seriesTicker, eventTicker, query(0), priority, signal);
  signal.throwIfAborted();
  let incomplete = read.incomplete === true;
  if (read.adjustedEndTs !== null && read.adjustedEndTs < lastEnd && read.markets.length > 0) {
    const fit = Math.max(1, Math.floor(EVENT_CANDLE_CAP / read.markets.length) - 1);
    if (fit < slots) {
      firstSlot = slots - fit;
      read = await client.eventCandles(seriesTicker, eventTicker, query(firstSlot), priority, signal);
      signal.throwIfAborted();
      incomplete ||= read.incomplete === true;
    }
  }
  // Whatever answer is used, if it still stops before the last slot, its newest part is missing.
  if (read.adjustedEndTs !== null && read.adjustedEndTs < lastEnd) incomplete = true;

  const markets = read.markets.map((m) => {
    // The latest bar with a mid, per slot: a slot's value is the mid at its end.
    const midOfSlot = new Map<number, number>();
    for (const bar of [...m.bars].sort((a, b) => a.endTs - b.endTs)) {
      if (bar.endTs <= fromTs + firstSlot * period || bar.endTs > lastEnd) continue;
      const mid = midOf(bar);
      if (mid === null) continue;
      midOfSlot.set(Math.ceil((bar.endTs - fromTs) / period) - 1, mid);
    }
    const points: EventHistoryPoint[] = [];
    let carried: number | null = null;
    for (let k = firstSlot; k < slots; k++) {
      carried = midOfSlot.get(k) ?? carried;
      points.push({ ts: endOfSlot(k), mid: carried });
    }
    return { ticker: m.ticker, points };
  });
  return { markets, incomplete };
}

/**
 * A bar's mid as a 0 to 1 number, or null when it has none (a placeholder is an empty side): the protocol's rule (`ladderMid`), which
 * the window's live point takes too, over the bar's sides with the placeholders taken out.
 */
function midOf(bar: LadderCandleBar): number | null {
  const mid = ladderMid(bidOf(bar.yesBidClose), askOf(bar.yesAskClose));
  return mid === null ? null : mid / ONE_DOLLAR;
}
