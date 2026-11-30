/**
 * The favorites' watch (Kenning's decision 58): each minute, one event at a time, it asks the local catalog for each favorite's status and hands the
 * looks to the caller, which applies them to the latest workspace; each change from a status already seen is passed on for its quiet alert.
 * One round at a time; the next starts `everyMs` after a round ends.
 */
import type { FavoriteStatus, WorkspaceFavorite } from '@improvedbroccoli/protocol';
import type { Timers } from '../data-port';
import type { FavoriteChange } from '../workspace/workspace-model';
import { FAVORITE_STATUS_WORDS } from './event-status';

export type FavoriteLook = { status: FavoriteStatus; title: string; closeTs: number | null };

export interface FavoritesWatchDeps {
  /** The favorites now, read at the start of each round (one starred meanwhile is looked at next round). */
  favorites: () => readonly WorkspaceFavorite[];
  /** One event's look in the catalog; null when the catalog can't answer now (it is left as it was this round). */
  look: (eventTicker: string) => Promise<FavoriteLook | null>;
  /** The round's looks, applied by the caller to the latest workspace (with setFavoriteStatuses); returns the changes it made. */
  apply: (seen: ReadonlyMap<string, FavoriteLook>) => FavoriteChange[];
  /** Each change: the caller raises the quiet alert and marks the star button. */
  onChange: (change: FavoriteChange) => void;
  timers: Timers;
  /** Between the end of one round and the start of the next; 60 000 by default. */
  everyMs?: number;
}

export interface FavoritesWatch {
  start(): void;
  stop(): void;
  /** A round soon (a favorite was just starred); one already running is not doubled. */
  poke(): void;
}

export const FAVORITES_WATCH_EVERY_MS = 60_000;

export function createFavoritesWatch(deps: FavoritesWatchDeps): FavoritesWatch {
  const everyMs = deps.everyMs ?? FAVORITES_WATCH_EVERY_MS;
  let running = false;
  let inRound = false;
  let pokeQueued = false;
  let timer: unknown = null;

  const clearTimer = (): void => {
    if (timer !== null) deps.timers.clearTimeout(timer);
    timer = null;
  };

  const round = async (): Promise<void> => {
    if (!running || inRound) return;
    inRound = true;
    clearTimer();
    try {
      const tickers = deps.favorites().map((f) => f.eventTicker);
      const seen = new Map<string, FavoriteLook>();
      for (const ticker of tickers) {
        let look: FavoriteLook | null = null;
        try {
          look = await deps.look(ticker);
        } catch {
          look = null;
        }
        if (!running) return;
        if (look) seen.set(ticker, look);
      }
      if (seen.size > 0) {
        for (const change of deps.apply(seen)) {
          if (!running) return;
          deps.onChange(change);
        }
      }
    } catch {
      // A failing caller must not end the watch: the next round tries again.
    } finally {
      inRound = false;
      if (running) {
        if (pokeQueued) {
          pokeQueued = false;
          void round();
        } else {
          timer = deps.timers.setTimeout(() => {
            timer = null;
            void round();
          }, everyMs);
        }
      }
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      void round();
    },
    stop() {
      running = false;
      pokeQueued = false;
      clearTimer();
    },
    poke() {
      if (!running) return;
      if (inRound) pokeQueued = true;
      else void round();
    },
  };
}

/** The alert's words: "<title or ticker> is now <status> (was <status>)". */
export function favoriteChangeText(change: FavoriteChange): string {
  return `${change.title || change.eventTicker} is now ${FAVORITE_STATUS_WORDS[change.to]} (was ${FAVORITE_STATUS_WORDS[change.from]})`;
}
