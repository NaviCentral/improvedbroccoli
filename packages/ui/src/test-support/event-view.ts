/** Builders for the tab's tests: a ready event of two named outcomes, and a market of it. */
import type { EventGridMarket, EventLiveView } from '@improvedbroccoli/protocol';
import { marketOf } from './model-fixtures';

export const market = (ticker: string, over: Partial<EventGridMarket> = {}): EventGridMarket => marketOf(ticker, { probability: null, value: {} as EventGridMarket['value'] }, over);

/** A ready event of named outcomes: no strikes, nothing proven. */
export function eventView(over: Partial<EventLiveView> = {}): EventLiveView {
  return {
    eventTicker: 'KXEV-1',
    state: 'ready',
    title: 'An event',
    subTitle: null,
    seriesTicker: 'KXEV',
    category: null,
    mutuallyExclusive: true,
    readAt: 1_700_000_000,
    flowWindowSec: 900,
    markets: [market('A'), market('B')],
    bidSum: null,
    askSum: null,
    coverage: { kind: 'not-proven', reason: 'no-numeric-bounds' },
    arbitrage: { kind: 'withheld', reason: 'not-proven' },
    probability: { kind: 'none', reason: 'no-numeric-bounds' },
    distribution: { kind: 'none', reason: 'no-numeric-bounds' },
    owner: { state: 'ready', method: 'power' },
    account: {} as EventLiveView['account'],
    ...over,
  };
}
