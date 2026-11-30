/**
 * The class of an event, which decides only the page's Outcomes section (docs/screen.md, "Event types"): KVoo's D62 and D63 as the
 * carried code knows them. Pure; it reads only what the page receives, the event's live view.
 */
import type { EventLiveView } from '@improvedbroccoli/protocol';

export type OutcomesKind = 'ladder' | 'grid' | 'single' | 'unknown';

/**
 * One market is `single`. A proven bracket (its coverage proof needs numeric strike bounds on every market) or a threshold (its
 * probabilities are reference prices), or, failing both, most markets (more than half) carrying a strike end (the ladder orders its rows by them), is
 * a `ladder`. Any other multi-outcome event, whose markets are named outcomes, is a `grid`. An event not read yet, not found, failed
 * or without markets is `unknown`: only a ready view says what the event is.
 */
export function classifyEvent(view: EventLiveView | undefined): OutcomesKind {
  if (!view || view.state !== 'ready' || view.markets.length === 0) return 'unknown';
  if (view.markets.length === 1) return 'single';
  if (view.coverage.kind === 'proven' || view.probability.kind === 'fair' || view.probability.kind === 'reference') return 'ladder';
  const withStrike = view.markets.filter((m) => m.strikeLo !== null || m.strikeHi !== null).length;
  return withStrike * 2 > view.markets.length ? 'ladder' : 'grid';
}

/** The class the tab shows: a re-read that is `unknown` for a moment (reading, failed) keeps the previous known class, so the Outcomes section does not blank. */
export function stickyClass(previous: OutcomesKind, next: OutcomesKind): OutcomesKind {
  return next === 'unknown' ? previous : next;
}
