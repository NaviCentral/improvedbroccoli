/**
 * Live data for the ticker box: the market's quote, status, order book and recording flag, as the core pushes them. It asks for the
 * book but no forming bar (`book: true, bars: false`), so it costs the core no candle requests, and it asks for recording
 * (`record: true`; see `tickerBoxSpec`). What it holds belongs to ONE ticker (see `live-market-state.ts`): asked for
 * another it shows nothing until that market's first data, and when the port is replaced what the old one pushed is dropped until the
 * new port's subscription answers. Changing the ticker or unmounting ends the subscription. The work itself is `watchMarket`
 * (`watch-market.ts`); this hook only holds its events in React state.
 *
 * `attempt` is a counter the page bumps to ask for the same ticker again (after a refusal, say): a new value ends the
 * subscription and starts a fresh one.
 */
import { useEffect, useState } from 'react';
import type { Timers } from './data-port';
import { forTicker, holdEvent, NO_LIVE, type Held, type LiveMarketState } from './live-market-state';
import { SILENCE_MS, tickerBoxSpec, watchMarket, type WatchClient } from './watch-market';

export { SILENCE_MS, tickerBoxSpec };

const REAL_TIMERS: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function useLiveMarket(client: WatchClient, ticker: string | undefined, attempt: number = 0): LiveMarketState {
  const [held, setHeld] = useState<Held>({ ticker: undefined, value: NO_LIVE });
  useEffect(() => {
    setHeld({ ticker, value: NO_LIVE });
    if (!ticker) return;
    return watchMarket(client, ticker, REAL_TIMERS, (event) => setHeld((prev) => holdEvent(prev, ticker, event)));
  }, [client, ticker, attempt]);
  return forTicker(held, ticker);
}
