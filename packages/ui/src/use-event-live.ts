/**
 * The live view of an event, for an event tab (`event-tab/use-tab-event.ts`, whose sections share it) and the track record: one
 * `event-subscribe` for as long as the event is shown (docs/desktop.md, "The page's event subscriptions").
 *
 * A different event starts clean, and so does a lost port: the request client tells `reset` (what was pushed is old) and sends the
 * subscription again on the next port. A refusal gives the core's words (`error`) and is asked again every `EVENT_RETRY_MS` on a fresh
 * subscription while the panel shows the event: before the core's `init` its channel has no event service, and at `init` the core
 * builds its channel again on the same port, so nothing else would send the subscription again. An unsubscribe for the refused id is
 * harmless: the core holds nothing for it.
 */
import type { EventLiveView } from '@improvedbroccoli/protocol';
import { useEffect, useRef, useState } from 'react';
import { liveEvent } from './data';
import type { Timers } from './data-port';
import type { EventLiveListener, EventSpec } from './request-client';

/** What a refusal shows when the core gave no words: an empty line would read as no refusal. */
export const REFUSED_WITHOUT_WORDS = 'The core refused without saying why';

/** How long a refused subscription waits before it is asked again. */
export const EVENT_RETRY_MS = 5000;

export interface EventLiveState {
  view: EventLiveView | undefined;
  /** The core's words for the latest refusal; empty while it holds the subscription or none was refused. */
  error: string;
}

/**
 * Watches an event's live view: `onState` hears the view at every push, the core's refusal (then a new subscription after
 * `EVENT_RETRY_MS`), and a clean state when the port is lost. Returns the way to stop (ends the subscription and the retry; safe twice).
 */
export function watchEventLive(
  live: (spec: EventSpec, listener: EventLiveListener) => () => void,
  spec: EventSpec,
  onState: (state: EventLiveState) => void,
  timers: Timers,
): () => void {
  let stopped = false;
  let stop: (() => void) | undefined;
  let retry: unknown = null;
  const start = (): void => {
    stop = live(spec, (e) => {
      if (stopped) return;
      if (e.kind === 'view') onState({ view: e.view, error: '' });
      else if (e.kind === 'reset') onState({ view: undefined, error: '' });
      else {
        onState({ view: undefined, error: e.message || REFUSED_WITHOUT_WORDS });
        // The core holds no subscription for this id now: end it here, and ask again on a fresh one later.
        stop?.();
        stop = undefined;
        if (retry === null) {
          retry = timers.setTimeout(() => {
            retry = null;
            if (!stopped) start();
          }, EVENT_RETRY_MS);
        }
      }
    });
  };
  start();
  return () => {
    if (stopped) return;
    stopped = true;
    if (retry !== null) timers.clearTimeout(retry);
    retry = null;
    stop?.();
    stop = undefined;
  };
}

/** A watch a hook holds in a ref: what it was started for, how to stop it, and whether its stop is waiting for the end of the task. */
export interface HeldWatch<W> {
  key: string;
  watch: W;
  stop: () => void;
  releasing: boolean;
}

/**
 * Starts a watch for `key`, or takes back the one the same hook released a moment ago for the same key. A hook's effect is run, undone
 * and run again on a component's first mount in React's StrictMode (development); the release only stops the watch at the end of the task,
 * so the second run takes the first one's watch back and the core hears one subscription, not two. A different key, or no second run,
 * stops it as before, a microtask later. `release` is the effect's cleanup.
 */
export function holdWatch<W>(slot: { current: HeldWatch<W> | null }, key: string, start: () => { watch: W; stop: () => void }): { watch: W; release: () => void } {
  let held = slot.current;
  if (held && held.key === key && held.releasing) held.releasing = false;
  else {
    held = { key, ...start(), releasing: false };
    slot.current = held;
  }
  const mine = held;
  return {
    watch: mine.watch,
    release: () => {
      mine.releasing = true;
      queueMicrotask(() => {
        if (!mine.releasing) return;
        mine.stop();
        if (slot.current === mine) slot.current = null;
      });
    },
  };
}

const PAGE_TIMERS: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * The live view of an event for a panel: the latest push, or the core's words for a refusal. `record` is whether the event's markets
 * are recorded; the grid and the ladder pass false. A change of `record` (like a change of event) ends the subscription and starts a new one.
 */
export function useEventLive(eventTicker: string | undefined, record = false): EventLiveState {
  const [state, setState] = useState<EventLiveState & { event: string | undefined }>({ event: undefined, view: undefined, error: '' });
  const slot = useRef<HeldWatch<null> | null>(null);
  useEffect(() => {
    setState({ event: eventTicker, view: undefined, error: '' });
    if (!eventTicker) return;
    // StrictMode runs this twice on a first mount: the second run takes the first one's subscription back.
    return holdWatch(slot, `${eventTicker}|${record}`, () => ({
      watch: null,
      stop: watchEventLive(liveEvent, { eventTicker, record }, (s) => setState({ event: eventTicker, ...s }), PAGE_TIMERS),
    })).release;
  }, [eventTicker, record]);
  // Only what belongs to the event now: the view of the one before is never shown under the new one.
  return state.event === eventTicker ? { view: state.view, error: state.error } : { view: undefined, error: '' };
}
