/** One event subscription for a tab, shared by every section of the tab: a thin wrapper over `useEventLive` (never recording). */
import type { EventLiveView } from '@improvedbroccoli/protocol';
import { useEventLive, type EventLiveState } from '../use-event-live';

export type TabEventState = 'idle' | 'reading' | 'live' | 'failed';

/** `idle` without an event; `failed` for the core's refusal, a failed read and an event Kalshi doesn't know; `live` once ready. */
export function tabEventState(eventTicker: string | null, live: EventLiveState): TabEventState {
  if (!eventTicker) return 'idle';
  if (live.error) return 'failed';
  const state = live.view?.state;
  return state === 'ready' ? 'live' : state === 'failed' || state === 'not-found' ? 'failed' : 'reading';
}

/** The view, the tab's state, and the core's words for a refusal (empty while it holds the event). */
export function useTabEvent(eventTicker: string | null): { view: EventLiveView | undefined; state: TabEventState; error: string } {
  const live = useEventLive(eventTicker ?? undefined, false);
  return { view: live.view, state: tabEventState(eventTicker, live), error: live.error };
}
