/** Builders the model tests share: a grid market with every number present, and the payoff panel's draft legs and range ends. */
import type { EventGridMarket, PayoffRangeEnd } from '@improvedbroccoli/protocol';
import type { DraftLeg } from '../payoff-model';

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

/** A draft leg of the payoff panel: yes side, one contract, no typed price. */
export const leg = (key: string, ticker: string, over: Partial<DraftLeg> = {}): DraftLeg => ({ key, ticker, side: 'yes', quantity: 100, priceText: '', ...over });

/** One end of an outcome's range. */
export const end = (value: string, inclusive = false): PayoffRangeEnd => ({ value, inclusive });
