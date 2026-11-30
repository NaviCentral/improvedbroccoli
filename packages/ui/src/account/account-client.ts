/**
 * The window's client for the account-wide orders and positions panel (step 14; docs/desktop.md).
 *
 * `state` follows the core's `account-state` subscription the way the ticket client follows a market's state: a refused subscription
 * (the core has no view yet) is asked again every ACCOUNT_STATE_RETRY_MS on a new id, a lost connection tells `reset` and is asked
 * again on the next port, and a subscription that hears nothing for ACCOUNT_STATE_SILENCE_MS is told `unavailable` ('silent') and asked
 * again on a new id. `cancel` is the ticket's own cancel by order key: it works for an order in any market, through the gateway.
 *
 * No logging: tickers, prices and keys never leave the page's state. Timers are an argument, so it runs in Node tests.
 */
import type { TicketCancelResult } from '@improvedbroccoli/protocol';
import type { Timers } from '../data-port';
import type { AccountStateEvent } from '../request-client';
import { TICKET_STATE_RETRY_MS, type TicketClient } from '../ticket/ticket-client';

export type { AccountStateEvent };

/** A refused account subscription is asked again after this long (the ticket's value). */
export const ACCOUNT_STATE_RETRY_MS = TICKET_STATE_RETRY_MS;
/** A subscription that hears nothing for this long is told `unavailable` ('silent') and asked again on a new id. The core pushes a view at every completed read (every 10 s, and soon after order changes), so 30 s of silence is three missed reads. */
export const ACCOUNT_STATE_SILENCE_MS = 30_000;

/** The part of the page's RequestClient the account panel uses (so a stand-in can test it). */
export interface AccountRequestClient {
  accountState(listener: (e: AccountStateEvent) => void): () => void;
}

export interface AccountClient {
  /** The account's view; a refused subscription is asked again every ACCOUNT_STATE_RETRY_MS; a lost connection tells `reset` and is asked again on the next port; a subscription that is silent for ACCOUNT_STATE_SILENCE_MS is told `unavailable` ('silent') and asked again on a new id. Returns the way to stop. */
  state(listener: (e: AccountStateEvent) => void): () => void;
  /** The ticket client's cancel by order key (never rejects: a timeout or reset → { kind: 'not-confirmed' }). */
  cancel(orderKey: string): Promise<TicketCancelResult>;
}

export function createAccountClient(request: AccountRequestClient, ticket: Pick<TicketClient, 'cancel'>, timers: Timers): AccountClient {
  return {
    cancel(orderKey) {
      return ticket.cancel(orderKey);
    },

    state(listener) {
      let stopped = false;
      let stopCurrent: (() => void) | null = null;
      let retry: unknown = null;
      let silence: unknown = null;

      const clearRetry = (): void => {
        if (retry === null) return;
        timers.clearTimeout(retry);
        retry = null;
      };

      const clearSilence = (): void => {
        if (silence === null) return;
        timers.clearTimeout(silence);
        silence = null;
      };

      const tell = (e: AccountStateEvent): void => {
        try {
          listener(e);
        } catch {
          // The listener's own failure: nothing to do here.
        }
      };

      // The watchdog: a subscription that hears nothing (a push or a refusal) for ACCOUNT_STATE_SILENCE_MS is told `unavailable`
      // ('silent') and asked again on a new id. A reset clears it (the port is gone; the next port's subscription is not watched
      // until its first push), a refusal hands over to the timed retry.
      const armSilence = (): void => {
        clearSilence();
        silence = timers.setTimeout(() => {
          silence = null;
          if (stopped) return;
          clearRetry();
          stopCurrent?.();
          tell({ kind: 'unavailable', message: 'silent' });
          if (!stopped) start();
        }, ACCOUNT_STATE_SILENCE_MS);
      };

      const start = (): void => {
        stopCurrent = request.accountState((e) => {
          if (stopped) return;
          if (e.kind === 'state') {
            armSilence();
          } else if (e.kind === 'unavailable') {
            // The core holds no subscription for it now: ask again after a while, on a new one.
            clearSilence();
            if (retry === null) {
              retry = timers.setTimeout(() => {
                retry = null;
                if (stopped) return;
                stopCurrent?.();
                start();
              }, ACCOUNT_STATE_RETRY_MS);
            }
          } else if (e.kind === 'reset') {
            // The port is gone: the subscription is sent again on the next port, so no timed retry on top of it.
            clearRetry();
            clearSilence();
          }
          tell(e);
        });
        // A new subscription is watched from the start: if nothing at all comes back, it is asked again.
        if (!stopped) armSilence();
      };

      start();
      return () => {
        if (stopped) return;
        stopped = true;
        clearRetry();
        clearSilence();
        stopCurrent?.();
      };
    },
  };
}
