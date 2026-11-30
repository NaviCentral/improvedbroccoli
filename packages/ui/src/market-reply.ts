/**
 * The catalog's answer about the watched market, as pure functions: the core's reply to the page's one-market request
 * (`{ type: 'market' }`, answered from the catalog or, when the catalog lacks the market, from Kalshi) becomes a small outcome the
 * ticker box keeps. Nothing here logs; a failed request says nothing to the owner (the status stays a dash).
 */
import type { CoreToUi, LiveMarketStatus } from '@improvedbroccoli/protocol';
import { RequestFailed } from './request-client';

/**
 * What the catalog said:
 * - `none`: nothing yet, or the request failed or timed out (no word to show, and no claim about the ticker);
 * - `known`: the market exists; `status` is its status when the catalog has one (a stale record's status is unknown, so null);
 * - `unknown`: Kalshi has no such market.
 */
export type CatalogOutcome = { kind: 'none' } | { kind: 'known'; status: LiveMarketStatus | null } | { kind: 'unknown' };

export const NO_CATALOG: CatalogOutcome = { kind: 'none' };

/** The reply to a market request (`Extract<CoreToUi, { type: 'market' }>`, checked loosely: the page trusts nothing it is handed). */
export function outcomeOfReply(reply: unknown): CatalogOutcome {
  if (typeof reply !== 'object' || reply === null) return NO_CATALOG;
  const r = reply as { type?: unknown; market?: unknown };
  if (r.type !== 'market' || typeof r.market !== 'object' || r.market === null) return NO_CATALOG;
  const m = r.market as Partial<Extract<CoreToUi, { type: 'market' }>['market']>;
  if (typeof m.status !== 'string' || m.status === '' || m.stale === true) return { kind: 'known', status: null };
  // Only a plain yes or no is a result; anything else Kalshi sent is not read as one.
  return { kind: 'known', status: { status: m.status, result: m.result === 'yes' || m.result === 'no' ? m.result : null } };
}

/** A failed request: "no such market" is an answer; anything else (timeout, reset, no port, another refusal) says nothing. */
export function outcomeOfFailure(err: unknown): CatalogOutcome {
  return err instanceof RequestFailed && err.reason === 'refused' && err.code === 'not-found' ? { kind: 'unknown' } : NO_CATALOG;
}

/**
 * Whether a failed request may succeed when asked again later: the core refused it for a reason other than "no such market" (its
 * catalog may still be starting, or it was busy) or did not answer in time. A reset and a missing port are asked again when a port
 * speaks (`failedForNoPort`, and the watch's reset); a reply of the wrong kind will not change.
 */
export function worthAskingAgain(err: unknown): boolean {
  if (!(err instanceof RequestFailed)) return false;
  if (err.reason === 'timeout') return true;
  if (err.reason !== 'refused' || err.code === 'not-found') return false;
  // Kalshi's own 4xx (the core words it "Kalshi returned an error (4xx)") will not change by asking again, except a 429: slow down.
  const status = kalshiStatus(err);
  return status === null || status >= 500 || status === 429;
}

/** The HTTP status the core's refusal words name ("Kalshi returned an error (429)"), or null when they name none. */
function kalshiStatus(err: RequestFailed): number | null {
  const m = /Kalshi returned an error \((\d{3})\)/.exec(err.message);
  return m ? Number(m[1]) : null;
}

/** Whether the refusal is Kalshi's "too many requests": the next ask waits longer. */
export function isRateLimited(err: unknown): boolean {
  return err instanceof RequestFailed && err.reason === 'refused' && kalshiStatus(err) === 429;
}

/** Whether the request failed only because the page had no port yet: it is asked again when the next port speaks. */
export function failedForNoPort(err: unknown): boolean {
  return err instanceof RequestFailed && err.reason === 'no-port';
}
