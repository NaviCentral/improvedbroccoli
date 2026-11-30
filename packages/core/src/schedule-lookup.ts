import type { MarketSchedule } from './live/hub';

/** The part of the candle service's `market` lookup that the schedule uses. */
export type MarketLookup = (
  ticker: string,
  opts: { refresh?: boolean },
) => Promise<{ context: { market: MarketSchedule & { eventTicker: string } }; refreshed: boolean }>;

/**
 * A market's schedule for the hub. A lookup that asked for a refresh and was answered from the cached catalog record (the fetch
 * failed) answers nothing, so the hub tries again instead of taking old times as a fresh read, which would drop newer lifecycle
 * times. A lookup that didn't ask for a refresh may use the cached copy.
 */
export async function scheduleFromLookup(
  market: MarketLookup,
  ticker: string,
  opts: { refresh?: boolean },
): Promise<MarketSchedule | undefined> {
  const { context, refreshed } = await market(ticker, opts);
  if (opts.refresh && !refreshed) return undefined;
  const m = context.market;
  return { eventTicker: m.eventTicker, status: m.status, openTs: m.openTs, closeTs: m.closeTs, result: m.result };
}
