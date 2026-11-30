/**
 * The data channel's client end. The preload forwards the port main made (one end goes to the core) with
 * `window.postMessage('improvedbroccoli-data-port', '*', [port])`; this module picks it up. A new port can arrive at any time (the core
 * restarted): the old one is closed and the exchange starts again on the new one.
 *
 * On each new port the page sends `settings-load` and waits for the reply with that id: `settings` means the channel works,
 * `error` is shown as such, and no reply within `REPLY_TIMEOUT_MS` is "no answer". Replies to other ids are ignored.
 *
 * The core also sends an id-less `feed` message (the live feed's state) when a channel attaches and at every change. Only the current
 * port's `feed` messages count, and only with the right shape; a new port forgets the old feed state until the new channel says.
 *
 * Other messages (the live pushes and the replies to requests) go to the request client, when one is given (src/request-client.ts), and
 * only from the current port: a message from a port that has been replaced never reaches it. The client takes the ids, so no two of the
 * page's messages share one. It is told about each new port and about the loss of the current one.
 *
 * Everything here takes its window, timers and port as arguments, so it runs in Node tests without a DOM.
 */
import type { CoreState, UiToCore } from '@improvedbroccoli/protocol';
import type { FeedInfo } from './feed-marker';
import type { PortClient } from './request-client';

/** What the page tells the owner about the channel. */
export type ChannelStatus =
  | { kind: 'waiting' }
  | { kind: 'connected' }
  | { kind: 'error'; message: string }
  | { kind: 'no-answer' };

export const DATA_PORT_MESSAGE = 'improvedbroccoli-data-port';
export const REPLY_TIMEOUT_MS = 5000;

/** The part of a MessagePort this module uses. */
export interface PortLike {
  postMessage(message: UiToCore): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface PortMessageEvent {
  data: unknown;
  source: unknown;
  ports: readonly unknown[];
}

/** The part of the window this module uses. */
export interface WindowLike {
  addEventListener(type: 'message', listener: (event: PortMessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: PortMessageEvent) => void): void;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * The port in a message event, if the event is the preload's hand-over: from this window itself, with the right data and a port.
 * The hand-over carries one port; if it carries more, the extras are closed so none is left open and unused.
 */
export function portFromEvent(event: PortMessageEvent, win: unknown): PortLike | null {
  if (event.source !== win || event.data !== DATA_PORT_MESSAGE) return null;
  const port = event.ports[0];
  if (!port) return null;
  for (const extra of event.ports.slice(1)) {
    try {
      (extra as Partial<PortLike>)?.close?.();
    } catch {
      // Already closed: nothing to do.
    }
  }
  return port as PortLike;
}

/** A core message that carries an id, read loosely: the rest of it is the core's business. */
function replyOf(data: unknown): { type: string; id: number; message?: string } | null {
  if (typeof data !== 'object' || data === null) return null;
  const d = data as { type?: unknown; id?: unknown; message?: unknown };
  if (typeof d.type !== 'string' || typeof d.id !== 'number') return null;
  return { type: d.type, id: d.id, ...(typeof d.message === 'string' ? { message: d.message } : {}) };
}

/** A `feed` message from the core (no id), if it has the right shape: a state word and the detail words. Anything else is null. */
export function feedOf(data: unknown): FeedInfo | null {
  if (typeof data !== 'object' || data === null) return null;
  const d = data as { type?: unknown; id?: unknown; state?: unknown; detail?: unknown };
  if (d.type !== 'feed' || d.id !== undefined) return null;
  if (typeof d.state !== 'string' || typeof d.detail !== 'string') return null;
  return { state: d.state, detail: d.detail };
}

/**
 * Starts listening for the data port. `onStatus` is told every change (it starts with `waiting`). `onFeed`, when given, is told the
 * latest feed state of the current port, and `null` at the start and on every new port (the state is unknown until that channel
 * says). `client`, when given, is attached to every new port and detached when the port is dropped. Returns the way to stop: it closes the current port and removes the listener.
 */
export function watchDataPort(
  win: WindowLike,
  onStatus: (status: ChannelStatus) => void,
  timers: Timers,
  onFeed: (feed: FeedInfo | null) => void = () => {},
  client?: PortClient,
): () => void {
  let port: PortLike | null = null;
  let timer: unknown = null;
  let nextId = 1;
  let stopped = false;

  const clearTimer = (): void => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  };

  const dropPort = (): void => {
    clearTimer();
    if (port) {
      client?.detach();
      port.onmessage = null;
      try {
        port.close();
      } catch {
        // Already closed: nothing to do.
      }
      port = null;
    }
  };

  const attach = (fresh: PortLike): void => {
    // The status leaves `connected` before the old port is dropped: dropping it makes the request client tell its subscriptions `reset`
    // at once, and a request one of them makes then is held by the page's data client instead of failing with no port.
    onStatus({ kind: 'waiting' });
    dropPort();
    port = fresh;
    onFeed(null);
    const id = client ? client.nextId() : nextId++;
    fresh.onmessage = (event) => {
      if (stopped || port !== fresh) return;
      const feed = feedOf(event.data);
      if (feed) {
        onFeed(feed);
        return;
      }
      const reply = replyOf(event.data);
      if (reply && reply.id === id && reply.type === 'settings') {
        clearTimer();
        onStatus({ kind: 'connected' });
      } else if (reply && reply.id === id && reply.type === 'error') {
        clearTimer();
        onStatus({ kind: 'error', message: reply.message ?? 'No reason given.' });
      } else {
        client?.receive(event.data); // not the settings answer: a push or a reply for the client, which knows its own ids
      }
    };
    timer = timers.setTimeout(() => {
      timer = null;
      if (!stopped && port === fresh) onStatus({ kind: 'no-answer' });
    }, REPLY_TIMEOUT_MS);
    try {
      fresh.postMessage({ type: 'settings-load', id });
    } catch {
      clearTimer();
      onStatus({ kind: 'error', message: 'The page could not send to the core.' });
    }
    // After the settings request, so it stays the first message on the port; the client sends its wanted subscriptions again here.
    client?.attach(fresh);
  };

  const listener = (event: PortMessageEvent): void => {
    if (stopped) return;
    const fresh = portFromEvent(event, win);
    if (fresh) attach(fresh);
  };

  win.addEventListener('message', listener);
  onStatus({ kind: 'waiting' });
  onFeed(null);

  return () => {
    stopped = true;
    win.removeEventListener('message', listener);
    dropPort();
  };
}

/**
 * The channel's row in plain words: a function of the channel's status and the core's state together, since the channel's own status
 * lags behind the core. While the core restarts or stops, whatever the channel last said is stale, so the row waits. Once the core gave
 * up there will be no channel, which is bad. "No answer" counts as bad only when the core says it is ready: during a slow start or
 * any other state the core simply is not up yet, so the row waits. `coreState` is null while main has not answered yet.
 */
export function channelLabel(status: ChannelStatus, coreState: CoreState | null | undefined): { text: string; tone: 'ok' | 'wait' | 'bad' } {
  if (coreState === 'gave-up') return { text: 'No data channel: the core stopped and will not restart', tone: 'bad' };
  if (coreState === 'restarting' || coreState === 'stopping') return { text: 'Waiting for the core', tone: 'wait' };
  switch (status.kind) {
    case 'waiting':
      return { text: 'Waiting for the core', tone: 'wait' };
    case 'connected':
      return { text: 'Connected: the core answered', tone: 'ok' };
    case 'error':
      return { text: `The core answered with an error: ${status.message}`, tone: 'bad' };
    case 'no-answer':
      return coreState === 'ready' ? { text: 'No answer from the core', tone: 'bad' } : { text: 'Waiting for the core', tone: 'wait' };
  }
}
