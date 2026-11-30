/**
 * The candle chart's live bars: one `live-subscribe` for the market with `bars: true` and the chart's interval (and no book, and no
 * recording: the ticker box and the event's own subscription decide that). The core pushes the bars that closed since its last push
 * (`finished`) and the one forming now (`bar`); `watchBars` hands them on, oldest first, and says when the port was lost (what the
 * chart holds may then have a gap, so the caller reads the REST bars again). The subscription is the request client's, so it follows a
 * new port by itself. `useLiveBars` holds it for a component and ends it when the market, the interval or `enabled` changes (a hidden
 * tab says false and so asks the core for no bars).
 */
import type { Bar, ChartInterval } from '@improvedbroccoli/protocol';
import { useEffect, useRef } from 'react';
import type { LiveClient, LiveEvent, LiveSpec } from '../request-client';

/** What the chart subscribes with. */
export function barsSpec(ticker: string, interval: ChartInterval): LiveSpec {
  return { ticker, periodMinutes: interval, book: false, bars: true };
}

/** The bars of a push, oldest first: those that closed, then the one forming. */
export function barsOfPush(message: Extract<LiveEvent, { kind: 'push' }>['message']): Bar[] {
  return [...(message.finished ?? []), ...(message.bar ? [message.bar] : [])];
}

export interface LiveBarsHandlers {
  onBars(bars: Bar[]): void;
  /** The port was lost: bars may have been missed. */
  onReset(): void;
}

/** Subscribes, and returns the way to stop; after it nothing more reaches the handlers. */
export function watchBars(client: LiveClient, ticker: string, interval: ChartInterval, handlers: LiveBarsHandlers): () => void {
  let stopped = false;
  const end = client.live(barsSpec(ticker, interval), (event) => {
    if (stopped) return;
    if (event.kind === 'push') {
      const bars = barsOfPush(event.message);
      if (bars.length > 0) handlers.onBars(bars);
    } else if (event.kind === 'reset') {
      handlers.onReset();
    }
    // A refusal (too many subscriptions, no live data) leaves the chart on its REST bars.
  });
  return () => {
    if (stopped) return;
    stopped = true;
    end();
  };
}

/** `watchBars` for a component: no subscription without a ticker or while `enabled` is false. The handlers can change without a new one. */
export function useLiveBars(client: LiveClient, ticker: string | null, interval: ChartInterval, enabled: boolean, handlers: LiveBarsHandlers): void {
  const held = useRef(handlers);
  held.current = handlers;
  useEffect(() => {
    if (!ticker || !enabled) return;
    return watchBars(client, ticker, interval, { onBars: (bars) => held.current.onBars(bars), onReset: () => held.current.onReset() });
  }, [client, ticker, interval, enabled]);
}
