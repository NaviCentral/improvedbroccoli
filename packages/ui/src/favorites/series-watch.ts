/**
 * The followed series' watch (Kenning's decision 63): each minute, one series at a time, it asks the local catalog for the series' open events and
 * hands the looks to the caller, which applies them to the latest workspace; each new open event of a series already looked at is passed
 * on for its quiet alert. One round at a time; the next starts `everyMs` after a round ends. Modelled on the favorites' watch.
 */
import type { WorkspaceEventRef, WorkspaceFavoriteSeries } from '@improvedbroccoli/protocol';
import type { Timers } from '../data-port';
import type { SearchClient } from '../market-search';
import type { SeriesNewEvent } from '../workspace/workspace-model';

/** A followed series' open events from the catalog; null when the catalog can't answer now (an error, the catalog not knowing the series,
 *  or still filling with none found): try again next round. */
export async function lookSeriesOpenEvents(client: SearchClient, seriesTicker: string): Promise<WorkspaceEventRef[] | null> {
  try {
    const r = await client.request({ type: 'series-open-events', seriesTicker }, 'series-open-events-result');
    if (!r.known) return null;
    if (r.filling && r.events.length === 0) return null;
    return r.events;
  } catch {
    return null;
  }
}

export interface SeriesWatchDeps {
  /** The followed series now, read at the start of each round. */
  series: () => readonly WorkspaceFavoriteSeries[];
  /** One series' open events; null when the catalog can't answer now (it is left as it was this round). */
  look: (seriesTicker: string) => Promise<readonly WorkspaceEventRef[] | null>;
  /** The round's looks, applied by the caller to the latest workspace (with setSeriesSeen); returns the changes it made. */
  apply: (seen: ReadonlyMap<string, readonly WorkspaceEventRef[]>) => SeriesNewEvent[];
  /** Each change: the caller raises the quiet alert and marks the star button. */
  onChange: (change: SeriesNewEvent) => void;
  timers: Timers;
  /** Between the end of one round and the start of the next; 60 000 by default. */
  everyMs?: number;
}

export interface SeriesWatch {
  start(): void;
  stop(): void;
  /** A round soon (a series was just followed); one already running is not doubled. */
  poke(): void;
}

export const SERIES_WATCH_EVERY_MS = 60_000;

export function createSeriesWatch(d: SeriesWatchDeps): SeriesWatch {
  const everyMs = d.everyMs ?? SERIES_WATCH_EVERY_MS;
  let running = false;
  let inRound = false;
  let pokeQueued = false;
  let timer: unknown = null;

  const clearTimer = (): void => {
    if (timer !== null) d.timers.clearTimeout(timer);
    timer = null;
  };

  const round = async (): Promise<void> => {
    if (!running || inRound) return;
    inRound = true;
    clearTimer();
    try {
      const tickers = d.series().map((s) => s.seriesTicker);
      const seen = new Map<string, readonly WorkspaceEventRef[]>();
      for (const ticker of tickers) {
        let look: readonly WorkspaceEventRef[] | null = null;
        try {
          look = await d.look(ticker);
        } catch {
          look = null;
        }
        if (!running) return;
        if (look) seen.set(ticker, look);
      }
      if (seen.size > 0) {
        for (const change of d.apply(seen)) {
          if (!running) return;
          d.onChange(change);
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
          timer = d.timers.setTimeout(() => {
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

/** The quiet alert's words: "<event title or ticker> is open, new in <series title or ticker>"; for several, "<n> new events open in <series>:
 *  <the first three titles or tickers>" and ", and <k> more" past three. */
export function seriesNewEventText(c: SeriesNewEvent): string {
  const series = c.seriesTitle || c.seriesTicker;
  const name = (e: WorkspaceEventRef): string => e.title || e.eventTicker;
  if (c.events.length === 1) return `${name(c.events[0]!)} is open, new in ${series}`;
  const more = c.events.length > 3 ? `, and ${c.events.length - 3} more` : '';
  return `${c.events.length} new events open in ${series}: ${c.events.slice(0, 3).map(name).join(', ')}${more}`;
}
