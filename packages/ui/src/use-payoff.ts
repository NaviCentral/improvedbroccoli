/**
 * The live payoff preview of an event, a list of legs and the preset cards' settings: one `payoff-subscribe` for as long as the panel
 * shows the event, a `payoff-legs` whenever the legs change and a `payoff-presets` whenever the settings change (docs/desktop.md, "The
 * page's event and payoff subscriptions").
 *
 * A different event starts clean, and so does a lost port: the request client tells `reset` (what was pushed is old) and subscribes
 * again on the next port with the latest legs and settings. A refusal shows the core's words, and the latest legs are sent through the
 * subscription again every `EVENT_RETRY_MS` while the panel shows the event, until a view comes: after a refusal the core holds no
 * subscription for the id, so the request client turns that into a fresh `payoff-subscribe` (the same legs included). Before the core's
 * `init` its channel has no event service, and at `init` the core builds its channel again on the same port, so nothing else would send
 * the subscription again.
 */
import type { PayoffLeg, PayoffPresetSpec, PayoffView } from '@improvedbroccoli/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { livePayoff } from './data';
import type { Timers } from './data-port';
import type { PayoffHandle, PayoffLiveListener, PayoffSpec } from './request-client';
import { EVENT_RETRY_MS, holdWatch, REFUSED_WITHOUT_WORDS, type HeldWatch } from './use-event-live';

const NO_PRESETS: readonly PayoffPresetSpec[] = [];

export interface PayoffState {
  /** The latest view the core pushed for the event; null before the first, after a refusal and after a lost port. */
  view: PayoffView | null;
  /** The core's words for the latest refusal; null while it holds the subscription or none was refused. */
  error: string | null;
}

/** A running watch of a payoff preview: new legs and settings (sent only when they differ by JSON), a retry, and the way to stop. */
export interface PayoffWatch {
  setLegs(legs: readonly PayoffLeg[]): void;
  setPresets(presets: readonly PayoffPresetSpec[]): void;
  /** Sends the latest legs through the subscription again: a fresh subscribe after a refusal, a harmless update on a live one. */
  retry(): void;
  /** Ends the subscription and the retry; hears nothing more. Safe twice. */
  stop(): void;
}

/**
 * Watches a payoff preview: `onState` hears each view for the event asked (a view for another is ignored), the core's refusal (then the
 * latest legs are sent again after `EVENT_RETRY_MS`, and again after each refusal, one retry at a time, until a view comes), and a clean
 * state when the port is lost. Legs and settings are compared by their JSON with the ones last sent, so the same ones send nothing.
 */
export function watchPayoff(
  live: (spec: PayoffSpec, listener: PayoffLiveListener) => PayoffHandle,
  spec: PayoffSpec,
  onState: (state: PayoffState) => void,
  timers: Timers,
): PayoffWatch {
  let stopped = false;
  let retryTimer: unknown = null;
  let latestLegs = JSON.stringify(spec.legs);
  let sentLegs = latestLegs;
  let sentPresets = JSON.stringify(spec.presets);
  const clearRetry = (): void => {
    if (retryTimer !== null) timers.clearTimeout(retryTimer);
    retryTimer = null;
  };
  const sendLatestLegs = (): void => {
    sentLegs = latestLegs;
    handle.setLegs(JSON.parse(latestLegs) as PayoffLeg[]);
  };
  const handle = live({ eventTicker: spec.eventTicker, legs: JSON.parse(latestLegs) as PayoffLeg[], presets: JSON.parse(sentPresets) as PayoffPresetSpec[] }, (e) => {
    if (stopped) return;
    if (e.kind === 'view') {
      if (e.view.eventTicker !== spec.eventTicker) return;
      clearRetry(); // the core holds the subscription again
      onState({ view: e.view, error: null });
    } else if (e.kind === 'reset') {
      // The request client subscribes again on the next port by itself, so a pending retry has nothing left to do.
      clearRetry();
      onState({ view: null, error: null });
    } else {
      onState({ view: null, error: e.message || REFUSED_WITHOUT_WORDS });
      // The core holds no subscription for this id now: the latest legs sent later become a fresh subscribe.
      if (retryTimer === null) {
        retryTimer = timers.setTimeout(() => {
          retryTimer = null;
          if (!stopped) sendLatestLegs();
        }, EVENT_RETRY_MS);
      }
    }
  });
  return {
    setLegs: (legs) => {
      if (stopped) return;
      latestLegs = JSON.stringify(legs);
      if (sentLegs === latestLegs) return;
      sendLatestLegs();
    },
    setPresets: (presets) => {
      if (stopped) return;
      const json = JSON.stringify(presets);
      if (sentPresets === json) return;
      sentPresets = json;
      handle.setPresets(JSON.parse(json) as PayoffPresetSpec[]);
    },
    retry: () => {
      if (!stopped) sendLatestLegs();
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearRetry();
      handle.close();
    },
  };
}

const PAGE_TIMERS: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * The latest view the core pushed for these legs, or the error it answered with. `view` is null before the first push, after a lost
 * port (what was pushed is old; the request client subscribes again on the next one) and under a different event. Legs and settings are
 * compared by their JSON, so a new array with the same ones sends nothing. `presets` is empty by default.
 *
 * `retry()` sends the current legs through the subscription again. If the core refused the subscription, the request client turns that
 * into a fresh `payoff-subscribe` with the latest legs and settings; on a live one it is a harmless `payoff-legs`. It does nothing
 * without a subscription, and is the same function across renders. After a refusal the hook also does this by itself every
 * `EVENT_RETRY_MS` until a view comes; the core's words stay shown until then.
 */
export function usePayoff(
  eventTicker: string | undefined,
  legs: readonly PayoffLeg[],
  presets: readonly PayoffPresetSpec[] = NO_PRESETS,
): { view: PayoffView | null; error: string | null; retry: () => void } {
  const [state, setState] = useState<PayoffState & { event: string | undefined }>({ event: undefined, view: null, error: null });
  const legsJson = JSON.stringify(legs);
  const presetsJson = JSON.stringify(presets);
  const watch = useRef<PayoffWatch | null>(null);
  const slot = useRef<HeldWatch<PayoffWatch> | null>(null);

  // A new event only: the legs and settings of this render are the latest, and later changes go through the effects below.
  useEffect(() => {
    setState({ event: eventTicker, view: null, error: null });
    watch.current = null;
    if (!eventTicker) return;
    // StrictMode runs this twice on a first mount: the second run takes the first one's subscription back.
    const held = holdWatch(slot, eventTicker, () => {
      const w = watchPayoff(
        livePayoff,
        { eventTicker, legs: JSON.parse(legsJson) as PayoffLeg[], presets: JSON.parse(presetsJson) as PayoffPresetSpec[] },
        (s) => setState({ event: eventTicker, ...s }),
        PAGE_TIMERS,
      );
      return { watch: w, stop: () => w.stop() };
    });
    watch.current = held.watch;
    return () => {
      watch.current = null;
      held.release();
    };
  }, [eventTicker]);

  // The watcher compares them with what it sent, so the first run after a subscribe sends nothing.
  useEffect(() => {
    watch.current?.setLegs(JSON.parse(legsJson) as PayoffLeg[]);
  }, [legsJson]);

  useEffect(() => {
    watch.current?.setPresets(JSON.parse(presetsJson) as PayoffPresetSpec[]);
  }, [presetsJson]);

  // Reads the ref when called, never during render, so it is the same function for the life of the panel.
  const retry = useCallback(() => {
    watch.current?.retry();
  }, []);

  // Only what belongs to the event now: the view of the one before is never shown under the new one.
  return state.event === eventTicker ? { view: state.view, error: state.error, retry } : { view: null, error: null, retry };
}
