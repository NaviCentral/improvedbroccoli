/**
 * One watch of one market, as a plain function the ticker box's hook wraps: subscribe with the ticker box's spec, start the silence
 * timer, start it over when the port is replaced (a reset), and hand every event to `onEvent`. It also asks the catalog about the
 * market once (a `market` request that makes the core read it from Kalshi, which also updates its catalog: one Kalshi read per watch, so a
catalog "active" cannot describe a market already past its close) and hands the answer on as a `catalog` event. A lost
 * port leaves no port to ask on, so the request is made again at the next sign of life from a port (the first push or refusal after
 * the reset); the same holds when the page had no port yet at the start. A request the core refused (its catalog may still be starting:
 * the live feed answers before the catalog is ready) or did not answer is made again every `CATALOG_RETRY_MS`, at most `CATALOG_TRIES`
 * times in all; an answer, "no such market" included, ends the asking, and so does a refusal that repeating cannot change (Kalshi's own 4xx other
than 429, which waits longer each time). A reply for an older request is ignored. It returns a stop function that
 * ends the subscription and the timer, after which nothing more reaches `onEvent`, so a late event from a stopped watch (an old
 * ticker, or React's StrictMode first run) cannot land in a new one.
 */
import type { CoreToUi } from '@improvedbroccoli/protocol';
import type { Timers } from './data-port';
import type { StateEvent } from './live-market-state';
import { failedForNoPort, isRateLimited, outcomeOfFailure, outcomeOfReply, worthAskingAgain } from './market-reply';
import type { LiveClient, LiveSpec } from './request-client';

/** The part of the request client the one-market request uses (the page's `RequestClient` has it). */
export interface MarketInfoClient {
  request(draft: { type: 'market'; ticker: string; refresh: boolean }, expect: 'market'): Promise<Extract<CoreToUi, { type: 'market' }>>;
}

/** What the ticker box's watch needs of the client: live subscriptions, and the one-market request. */
export type WatchClient = LiveClient & MarketInfoClient;

/** How long a watch may stay without real data before the box says the ticker may not exist. */
export const SILENCE_MS = 8000;

/** A refused or unanswered catalog request is made again after this long (the core's catalog may still be starting). */
export const CATALOG_RETRY_MS = 3000;

/** After Kalshi's "too many requests" the wait doubles each time (3 s, 6 s, ...) up to this. */
export const CATALOG_RETRY_MAX_MS = 60_000;

/** The most asks of the catalog per watch (the first one included) before the status is left a dash; a new port starts the count over. */
export const CATALOG_TRIES = 10;

/**
 * What the ticker box subscribes with: the quote and the order book (the order-book view under the quote shows it), no forming bar, and recorded
 * (the owner chose that the market a page watches is recorded, its book included, and a quote-only subscription is not unless it says so).
 */
export function tickerBoxSpec(ticker: string): LiveSpec {
  return { ticker, periodMinutes: 60, book: true, bars: false, record: true };
}

export function watchMarket(client: WatchClient, ticker: string, timers: Timers, onEvent: (event: StateEvent) => void, silenceMs: number = SILENCE_MS): () => void {
  let stopped = false;
  let timer: unknown;
  /** The number of the latest request: only its reply counts. */
  let asked = 0;
  /** The request must be made again when a port next speaks. */
  let askAgain = false;
  /** How many asks since the start or the last reset, and the timer of the next one after a failure. */
  let tries = 0;
  let retryTimer: unknown;
  const cancelRetry = (): void => {
    if (retryTimer !== undefined) timers.clearTimeout(retryTimer);
    retryTimer = undefined;
  };
  const ask = (): void => {
    askAgain = false;
    cancelRetry();
    tries += 1;
    const mine = ++asked;
    const current = (): boolean => !stopped && mine === asked;
    let pending: Promise<Extract<CoreToUi, { type: 'market' }>>;
    try {
      pending = client.request({ type: 'market', ticker, refresh: true }, 'market');
    } catch (err) {
      pending = Promise.reject(err);
    }
    pending.then(
      (reply) => {
        if (current()) onEvent({ kind: 'catalog', outcome: outcomeOfReply(reply) });
      },
      (err: unknown) => {
        if (!current()) return;
        if (failedForNoPort(err)) askAgain = true;
        else if (worthAskingAgain(err) && tries < CATALOG_TRIES) {
          retryTimer = timers.setTimeout(() => {
            retryTimer = undefined;
            if (current()) ask();
          }, isRateLimited(err) ? Math.min(CATALOG_RETRY_MAX_MS, CATALOG_RETRY_MS * 2 ** (tries - 1)) : CATALOG_RETRY_MS);
        }
        const outcome = outcomeOfFailure(err);
        if (outcome.kind !== 'none') onEvent({ kind: 'catalog', outcome });
      },
    );
  };
  const arm = (): void => {
    if (timer !== undefined) timers.clearTimeout(timer);
    timer = timers.setTimeout(() => {
      if (!stopped) onEvent({ kind: 'silent' });
    }, silenceMs);
  };
  arm();
  ask();
  const unsubscribe = client.live(tickerBoxSpec(ticker), (event) => {
    if (stopped) return;
    // After a lost port the box waits again, so the silence timer starts over.
    if (event.kind === 'reset') {
      arm();
      cancelRetry();
      tries = 0;
      askAgain = true;
    } else if (askAgain) {
      ask();
    }
    onEvent(event);
  });
  return () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) timers.clearTimeout(timer);
    timer = undefined;
    cancelRetry();
    unsubscribe();
  };
}
