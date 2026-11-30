/** Builders the model tests share: a grid market with every number present. */
import type { EventGridMarket } from '@improvedbroccoli/protocol';

/**
 * A market with every number present; tests null the ones they need. Prices in $0.0001 units, quantities in 0.01 contracts.
 * `base` holds the two fields that differ between the callers' defaults: the probability and the value figures.
 */
export function marketOf(ticker: string, base: Pick<EventGridMarket, 'probability' | 'value'>, over: Partial<EventGridMarket> = {}): EventGridMarket {
  return {
    ticker,
    label: `Outcome ${ticker}`,
    status: 'active',
    result: null,
    openTs: 1_700_000_000,
    closeTs: 1_800_000_000,
    yesBid: 4100,
    yesBidQty: 12_345,
    yesAsk: 4300,
    yesAskQty: 500,
    last: 4200,
    volume: 1_000_000,
    openInterest: 250_000,
    book: 'live',
    weightOfMoney: 0.625,
    netTakerFlow: 1200,
    payout: 'one-dollar',
    probability: base.probability,
    mine: null,
    value: base.value,
    strikeLo: null,
    strikeHi: null,
    ...over,
  };
}
