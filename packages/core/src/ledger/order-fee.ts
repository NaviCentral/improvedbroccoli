/**
 * A market's event and the fee that may apply to an order on it, for pricing an order the committed orders lack (step 7b-ii;
 * KaDesk's decision 26 point 2). The market's event comes from Kalshi's market read (an order carries no event ticker); the fee from the same reads and
 * rules as the pricing's (`readEventView`, `feeInputsFrom`, `resolveFee`): the event, its series and both fee-change lists, read fresh.
 * No live fee updates are passed: the lists are read after the rows, so a change the rows miss is in them (and order-cost.ts counts
 * every listed change from the order's creation on).
 *
 * Never throws: a read that fails, a market without an event, or a fee the rules hold back now (unknown, out of date, a flat fee)
 * answers undefined, and the caller treats the order as unpriced. The answer's `largestSince` is undefined too when the fee from a
 * time on can't be known (order-cost.ts `largestMultiplierSince`).
 */
import type { ExactDecimal } from '../kalshi/decimal';
import { Priority } from '../kalshi/rate-limiter';
import { feeInputsFrom } from '../pricing/adapters';
import { resolveFee } from '../pricing/fees';
import { readEventView, type PricingClient } from '../pricing/reads';
import { largestMultiplierSince } from './order-cost';

/** The client calls it uses (the REST client has them). */
export type FeeClient = PricingClient & { marketRaw(ticker: string, priority?: Priority): Promise<Record<string, unknown>> };

export interface MarketFee {
  eventTicker: string;
  /** The largest multiplier that may be in force from this time (Unix ms) on, or undefined when it can't be known. */
  largestSince(fromMs: number): ExactDecimal | undefined;
}

/**
 * The market's event and its fees, or undefined when either can't be known. `nowMs` is the core's clock. `priority` is the reads' (Background for the
 * order reconciler; the gateway's, step 9a, are the order path's own tier: Orders).
 */
export async function feeOfMarket(client: FeeClient, ticker: string, nowMs: () => number = Date.now, priority: Priority = Priority.Background): Promise<MarketFee | undefined> {
  try {
    const market = await client.marketRaw(ticker, priority);
    const eventTicker = market['event_ticker'];
    if (typeof eventTicker !== 'string' || eventTicker === '') return undefined;
    const now = (): number => Math.floor(nowMs() / 1000);
    const reads = await readEventView({ client, now, nowMs }, eventTicker, priority);
    const inputs = feeInputsFrom(reads, [], now());
    const result = resolveFee(inputs);
    if (result.kind !== 'value') return undefined;
    const fee = result.value;
    return {
      eventTicker,
      largestSince: (fromMs) => (Number.isFinite(fromMs) ? largestMultiplierSince(inputs, fee, Math.floor(fromMs / 1000)) : undefined),
    };
  } catch {
    return undefined;
  }
}
