/**
 * The core's REST clients for a run: the `KalshiPublicClient` that the catalog sync, the candle service and the owner's reads go through, with the
 * rate limiter it takes its requests from (docs/market-data.md; KaDesk's decisions 16 and 18), and beside it the perps reads' own client and limiter
 * (`createPerpsRest`, the chart phase; read-only, its account reads signed with Kalshi's time in a real run).
 *
 * The request rate is the owner's choice of 2026-11-17: 100 tokens a second, which is about 10 reads a second at Kalshi's usual cost of
 * 10 tokens a request, and half of what Kalshi documents for the Basic tier's read budget (200 tokens a second, with buckets that hold
 * up to three seconds; docs.kalshi.com, "Rate Limits and Tiers", checked 2026-11-17). Kalshi sends no Retry-After with a 429 and
 * recommends exponential backoff, which the client does. The limiter is the existing `TokenBucket`: it halves its rate on each 429,
 * down to a tenth of the starting rate, and recovers slowly. Public endpoints also charge the caller's IP budget first, a separate
 * budget that Kalshi's page doesn't size, so the rate here is a ceiling we choose, not a measured limit. The catalog sync runs behind
 * the owner's reads (the client's `Priority.Background` against `Priority.Interactive`, and the order path's own reads at `Priority.Orders`, ahead of both), which the limiter serves in that order.
 *
 * The environment is required and exact, so a run is never production by accident. A real run gives the client only the environment
 * and the limiter: the client then takes Kalshi's documented address for that environment (`KALSHI_BASE_URLS`, refusing any other by
 * the address rule in `@improvedbroccoli/kalshi-sign`) and the global `fetch`. A simulated run gives it the simulated Kalshi's own `fetch` and
 * `SYNTHETIC_BASE_URL` (a port `fetch` refuses, so a slip reaches nothing). A simulated run without the simulated Kalshi throws: it
 * never falls back to a real address or to the global `fetch`.
 *
 * Logs are fixed phrases: never an address, a ticker or a key.
 */
import { KALSHI_BASE_URLS, type KalshiEnvironment } from '@improvedbroccoli/kalshi-sign';
import { measuring, type ClockOffset } from './kalshi/clock-offset';
import { KalshiPublicClient } from './kalshi/client';
import { PERPS_BASIC_TOKENS_PER_SECOND } from './kalshi/margin-client';
import type { OrderFetch } from './kalshi/orders';
import type { Warn } from './kalshi/parse';
import { TokenBucket } from './kalshi/rate-limiter';
import { isRecordedRead, recordingFetch, type RestLine } from './kalshi/rest-recorder';
import { SYNTHETIC_BASE_URL, type SyntheticKalshi } from './kalshi/synthetic';

/** What `createKalshiRest` says for an environment that is not exactly `'production'` (a value that came in from outside the types). */
export const BAD_REST_ENVIRONMENT = 'the environment must be production';
/** What it says for a `synthetic` that is not a boolean. */
export const BAD_REST_SYNTHETIC = 'synthetic must be true or false';
/** What it says for a simulated run that was not given the simulated Kalshi (or was given one with no `fetch`): nothing falls back to a real address. */
export const NO_SIMULATED_REST = 'a simulated run needs the simulated Kalshi';
/** What it says for a real run that was given a simulated Kalshi, or a simulated one made for the other environment. */
export const WRONG_SIMULATED_REST = 'the simulated Kalshi does not belong to this run';

/** The request rate, in tokens a second: the owner's choice, 2026-11-17, half of Kalshi's Basic read budget (docs/market-data.md). */
export const READ_TOKENS_PER_SECOND = 100;

/**
 * The order client's own read bucket, in tokens a second (the core builds it; `core-control.ts`). Kalshi's Basic tier allows 200 read tokens a second:
 * the catalog's client takes 100 (above) and the order reads 50, so the two stay within it and neither depends on the other.
 */
export const ORDER_READ_TOKENS_PER_SECOND = 50;

/**
 * The perps reads' bucket, in tokens a second: half of Kalshi's Basic perps read budget (`PERPS_BASIC_TOKENS_PER_SECOND`, 400), as the catalog's client
 * takes half of the event markets' (the owner's rule of 2026-11-17). Whether unsigned perps reads also share a per-IP budget with the event reads is unverified.
 */
export const PERPS_READ_TOKENS_PER_SECOND = PERPS_BASIC_TOKENS_PER_SECOND / 2;

/**
 * The perps order client's write bucket, in tokens a second (the core builds its writer; `core-control.ts`, step 5e-2): Kalshi's Basic perps write budget, apart
 * from the event markets' (docs/kalshi-facts.md: "Perps limits are separate from predictions: Basic is 400 read and 200 write tokens a second").
 */
export const PERPS_WRITE_TOKENS_PER_SECOND = 200;

/**
 * The perps order client's own read bucket, in tokens a second (the core builds it; step 5e-2): with the perps reads' 200 (`PERPS_READ_TOKENS_PER_SECOND`), 300 of
 * Kalshi's Basic perps read budget of 400, so the two stay within it and neither depends on the other.
 */
export const PERPS_ORDER_READ_TOKENS_PER_SECOND = 100;

export interface KalshiRest {
  client: KalshiPublicClient;
  /** The one limiter the client takes its requests from. */
  limiter: TokenBucket;
}

export function createKalshiRest(o: {
  environment: KalshiEnvironment;
  synthetic: boolean;
  /** The simulated Kalshi's REST fake (from the live module's feed side); required in a simulated run, and refused in a real one. */
  fake?: SyntheticKalshi;
  /**
   * Told about records the client skipped or cut a field from. A message names the market, event or series it is about, so a caller
   * counts these and never logs them.
   */
  onWarning?: Warn;
  /** Told the `Date` header of every answer of a real run (step 9c-i): improvedbroccoli's offset from Kalshi's clock is measured from them. */
  clock?: ClockOffset;
  /**
   * Told each exchange of a real run that its REST client makes on an order-path route (positions, balance, Kalshi's portfolio timestamp,
   * the exchange status and the netting setting: `isOrderPathRead`), once per attempt, for the private raw recording (step 10b, KaDesk's decision 8
   * point 8). Those are recorded by route, whoever reads them, and never a request header. A read of the shared market, series or event
   * routes is told only when it was made at the order path's tier (`Priority.Orders`: the gateway's market and fee reads, and the Close's
   * market read; KaDesk's decision 65 point 2: `isRecordedRead`); the catalog's, the event views', the ticket's and the ladder's reads of the same
   * routes are not. Every other route is not told either: candles and the other signed portfolio reads (settlements, deposits and the
   * like). A simulated run records nothing.
   */
  recordRest?: (line: RestLine) => void;
  log: (line: string) => void;
}): KalshiRest {
  // A failing logger must not stop the client from being built.
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // nothing to do: the line is only a note
    }
  };
  // Checked at run time, as the client checks its own: a value from outside the types must not pick an address by accident.
  if (o.environment !== 'production') throw new Error(BAD_REST_ENVIRONMENT);
  if (typeof o.synthetic !== 'boolean') throw new Error(BAD_REST_SYNTHETIC);
  const limiter = new TokenBucket({ tokensPerSecond: READ_TOKENS_PER_SECOND });
  if (!o.synthetic) {
    if (o.fake !== undefined) throw new Error(WRONG_SIMULATED_REST);
    log('Kalshi REST: Kalshi address');
    const clock = o.clock;
    const recordRest = o.recordRest;
    // The clock's wrapper goes on the global fetch first and sees each answer as it comes; the recording wrapper goes outside it (step 10b),
    // so it reads a clone of the answer the clock has already measured, and the offset is measured exactly as before. With only a
    // recorder, the client is given the wrapped global fetch (the same call its own default makes); with neither, it keeps its default.
    let fetchFn: ((url: string, init?: RequestInit) => Promise<Response>) | undefined =
      clock === undefined ? undefined : measuring((url: string, init?: RequestInit) => fetch(url, init), clock);
    if (recordRest !== undefined) {
      fetchFn = recordingFetch(fetchFn ?? ((url: string, init?: RequestInit) => fetch(url, init)), { record: recordRest, include: isRecordedRead });
    }
    return {
      client: new KalshiPublicClient({
        environment: o.environment,
        limiter,
        onWarning: o.onWarning,
        ...(fetchFn === undefined ? {} : { fetch: fetchFn }),
        ...(clock === undefined ? {} : { signNow: () => clock.signNow() }),
      }),
      limiter,
    };
  }
  const fake = o.fake;
  // A missing fake, or one with no `fetch` of its own, would leave the client on the global `fetch`: refused, never defaulted.
  if (fake === undefined || fake === null || typeof fake.fetch !== 'function') throw new Error(NO_SIMULATED_REST);
  if (fake.environment !== o.environment) throw new Error(WRONG_SIMULATED_REST);
  log('Kalshi REST: simulated Kalshi');
  return {
    client: new KalshiPublicClient({ environment: o.environment, baseUrl: SYNTHETIC_BASE_URL, fetch: fake.fetch, limiter, onWarning: o.onWarning }),
    limiter,
  };
}

/**
 * The perps reads' REST client for a run (the chart phase's perp reads; read-only, unsigned): a second `KalshiPublicClient`, beside the one above, with
 * its own limiter at half of Kalshi's Basic perps budget (`PERPS_READ_TOKENS_PER_SECOND`: perps reads have a budget of their own at Kalshi), so a perp
 * tab's polling never spends the event markets' budget nor waits behind the catalog. The environment and the simulated Kalshi are checked as
 * `createKalshiRest` checks them, with the same fixed messages: a real run gets Kalshi's documented address and the global `fetch`; a simulated run the
 * simulated Kalshi's (which answers the margin reads), never a real address. No recording, and nothing measured into the clock. Its market reads are
 * unsigned; its account reads (the margin account: positions, fills, funding, fee rates, balance) are signed, and the perps side's reads and closes rely
 * on them, so a real run signs them with Kalshi's time (`signNow`, the core's clock), as the event client's reads: a PC clock far off would fail them all.
 */
export function createPerpsRest(o: {
  environment: KalshiEnvironment;
  synthetic: boolean;
  fake?: SyntheticKalshi;
  /** The time a real run's signed reads are signed with (the core gives Kalshi's, `ClockOffset.signNow`); the PC's without it. A simulated run ignores it. */
  signNow?: () => number;
  log: (line: string) => void;
}): KalshiRest {
  if (o.environment !== 'production') throw new Error(BAD_REST_ENVIRONMENT);
  if (typeof o.synthetic !== 'boolean') throw new Error(BAD_REST_SYNTHETIC);
  const limiter = new TokenBucket({ tokensPerSecond: PERPS_READ_TOKENS_PER_SECOND });
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // the line is only a note
    }
  };
  if (!o.synthetic) {
    if (o.fake !== undefined) throw new Error(WRONG_SIMULATED_REST);
    log('Kalshi perps REST: Kalshi address');
    const signNow = o.signNow;
    return { client: new KalshiPublicClient({ environment: o.environment, limiter, ...(signNow === undefined ? {} : { signNow: () => signNow() }) }), limiter };
  }
  const fake = o.fake;
  if (fake === undefined || fake === null || typeof fake.fetch !== 'function') throw new Error(NO_SIMULATED_REST);
  if (fake.environment !== o.environment) throw new Error(WRONG_SIMULATED_REST);
  log('Kalshi perps REST: simulated Kalshi');
  return { client: new KalshiPublicClient({ environment: o.environment, baseUrl: SYNTHETIC_BASE_URL, fetch: fake.fetch, limiter }), limiter };
}

/**
 * Where the order client talks, for a run (the order client in `kalshi/orders.ts` takes its address and its `fetch` as arguments): a real run gets
 * Kalshi's documented address for the environment (`KALSHI_BASE_URLS`) and the global `fetch`; a simulated run gets the simulated Kalshi's own address
 * and `fetch` (which the order client refuses to use for orders anyway), and never falls back to a real address or the global `fetch`. The checks are
 * those of `createKalshiRest`, with the same fixed messages.
 */
export function orderTransport(o: { environment: KalshiEnvironment; synthetic: boolean; fake?: SyntheticKalshi }): { baseUrl: string; fetch: OrderFetch } {
  if (o.environment !== 'production') throw new Error(BAD_REST_ENVIRONMENT);
  if (typeof o.synthetic !== 'boolean') throw new Error(BAD_REST_SYNTHETIC);
  if (!o.synthetic) {
    if (o.fake !== undefined) throw new Error(WRONG_SIMULATED_REST);
    return { baseUrl: KALSHI_BASE_URLS[o.environment], fetch: (url, init) => fetch(url, init) };
  }
  const fake = o.fake;
  if (fake === undefined || fake === null || typeof fake.fetch !== 'function') throw new Error(NO_SIMULATED_REST);
  if (fake.environment !== o.environment) throw new Error(WRONG_SIMULATED_REST);
  return { baseUrl: SYNTHETIC_BASE_URL, fetch: (url, init) => fake.fetch(url, init as never) as ReturnType<OrderFetch> };
}
