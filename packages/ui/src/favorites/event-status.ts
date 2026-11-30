/**
 * An event's status from improvedbroccoli's local catalog (Kenning's decision 58): the search history and the favorites ask the catalog, never Kalshi. The
 * catalog is refreshed from Kalshi every 15 minutes, so a status is as fresh as its last sync.
 */
import type { FavoriteStatus } from '@improvedbroccoli/protocol';
import type { SearchClient } from '../market-search';

/** The catalog's search returns at most this many markets; an event's markets are found by its ticker. */
const LOOK_LIMIT = 100;

/** A favorite's status in the owner's words. */
export const FAVORITE_STATUS_WORDS: Record<FavoriteStatus, string> = {
  open: 'open',
  paused: 'paused',
  closed: 'closed',
  settled: 'settled',
  unknown: 'not in the catalog',
};

/**
 * The event's status from its markets' words in the catalog: open when any market is open (Kalshi's 'active' or 'open'), else paused when
 * any is paused ('inactive', 'paused'), else closed when any is closed, determined, disputed or amended, else settled when every one is
 * settled ('finalized', 'settled'); unknown with none, or with only words not listed here.
 */
export function eventStatusOf(hits: readonly { eventTicker: string; status: string }[], eventTicker: string): FavoriteStatus {
  const words = new Set(hits.filter((h) => h.eventTicker === eventTicker).map((h) => h.status));
  if (words.size === 0) return 'unknown';
  if (words.has('active') || words.has('open')) return 'open';
  if (words.has('inactive') || words.has('paused')) return 'paused';
  if (words.has('closed') || words.has('determined') || words.has('disputed') || words.has('amended')) return 'closed';
  if ([...words].every((w) => w === 'finalized' || w === 'settled')) return 'settled';
  return 'unknown';
}

/** The words of a market still trading (open or paused), as `eventStatusOf` reads them. */
const TRADING_WORDS = new Set(['active', 'open', 'inactive', 'paused']);

/** The event's status, title and close (the earliest close among its open or paused markets, null with none) from the catalog, or null when the catalog can't answer now (not ready, a timeout, or still filling with
 *  none of the event's markets in it yet): try again later. */
export async function lookEventStatus(client: SearchClient, eventTicker: string): Promise<{ status: FavoriteStatus; title: string; closeTs: number | null } | null> {
  try {
    const reply = await client.request({ type: 'search', text: eventTicker, limit: LOOK_LIMIT }, 'search-result');
    if (reply.filling && !reply.hits.some((h) => h.eventTicker === eventTicker)) return null;
    const title = reply.hits.find((h) => h.eventTicker === eventTicker && h.eventTitle)?.eventTitle ?? '';
    const closes = reply.hits
      .filter((h) => h.eventTicker === eventTicker && TRADING_WORDS.has(h.status) && h.closeTs !== null)
      .map((h) => h.closeTs as number);
    return { status: eventStatusOf(reply.hits, eventTicker), title, closeTs: closes.length > 0 ? Math.min(...closes) : null };
  } catch {
    return null;
  }
}
