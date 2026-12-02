import { createAccountClient, type AccountClient } from './account/account-client';
import { watchDataPort, type ChannelStatus } from './data-port';
import type { FeedInfo } from './feed-marker';
import { RequestClient } from './request-client';
import { createTicketClient, type TicketClient } from './ticket/ticket-client';

/**
 * The page's one data channel, started when this module loads (as the page's script runs), so a port the preload hands over
 * early is not missed while React is still mounting. The page lives as long as the window: it is never stopped.
 */
let status: ChannelStatus = { kind: 'waiting' };
// The live feed's latest state from the current port: null (unknown) until the channel says, and again on every new port. The snapshot
// is the same object until a feed message arrives, as `useSyncExternalStore` needs.
let feed: FeedInfo | null = null;
const listeners = new Set<() => void>();

/**
 * The page's one request client: live subscriptions go through it and follow the current port (made again on a new one).
 * Its timers are the global ones, so it exists even where there is no window.
 */
export const liveClient = new RequestClient({
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
});

/** The page's one ticket client (the ticket panel's previews, orders and state), made once from the page's request client and the global timers. */
export const ticketClient: TicketClient = createTicketClient(liveClient, {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
});

/** The page's one account client (the account-wide orders and positions panel's view, and its cancel through the ticket client). */
export const accountClient: AccountClient = createAccountClient(liveClient, ticketClient, {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
});

if (typeof window !== 'undefined') {
  watchDataPort(
    window,
    (next) => {
      status = next;
      for (const l of [...listeners]) l();
    },
    {
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
    },
    (next) => {
      // A repeat of the same words is no change: keep the snapshot's identity.
      if (next === null ? feed === null : feed !== null && feed.state === next.state && feed.detail === next.detail) return;
      feed = next;
      for (const l of [...listeners]) l();
    },
    liveClient,
  );
}

export const subscribeChannel = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const channelSnapshot = (): ChannelStatus => status;

export const feedSnapshot = (): FeedInfo | null => feed;
