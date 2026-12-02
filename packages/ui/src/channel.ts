import { createAccountClient, type AccountClient } from './account/account-client';
import { perpsAlertOf } from './alerts/alerts-model';
import { reportPerpsAlert } from './alerts/alerts-store';
import { watchDataPort, type ChannelStatus } from './data-port';
import type { FeedInfo } from './feed-marker';
import { createPerpsTicketClient, type PerpsTicketClient } from './perp/perps-ticket-client';
import { RequestClient, type PortClient } from './request-client';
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

/** The page's one perps ticket client (decision 46: the small perps ticket's take, Close and positions), made once from the page's request client. */
export const perpsTicketClient: PerpsTicketClient = createPerpsTicketClient(liveClient);

/**
 * The port client the channel hands messages to: the core's no-id `perps-alert` push (decision 50's 120a and decision 45) raises its alert, as the `feed`
 * push reaches the alerts store; every other message goes on to the request client.
 */
export function withPerpsAlerts(client: PortClient, report: (what: 'outside-subaccount' | 'close-not-filling') => void): PortClient {
  return {
    nextId: () => client.nextId(),
    attach: (port) => client.attach(port),
    detach: () => client.detach(),
    receive: (data) => {
      const what = perpsAlertOf(data);
      if (what !== null) report(what);
      else client.receive(data);
    },
  };
}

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
    withPerpsAlerts(liveClient, reportPerpsAlert),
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
