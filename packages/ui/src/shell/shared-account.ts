/**
 * The page's one shared account subscription. The core allows 4 `account-subscribe`s, and every event tab, the side panel's Account
 * section, the Account tab, the toolbar's summary and the alerts want the account's view, so they share ONE core subscription (the account client's `state`): it starts
 * with the first listener, each state is fanned out to all, a listener added later is told the latest at once, and it ends with the last
 * one's stop. A tab and the toolbar follow it through `useSharedAccount`.
 */
import type { AccountView } from '@improvedbroccoli/protocol';
import { useEffect, useState } from 'react';
import type { AccountClient, AccountStateEvent } from '../account/account-client';
import { accountClient } from '../channel';

export function createSharedAccountClient(base: AccountClient): AccountClient {
  const listeners = new Set<(e: AccountStateEvent) => void>();
  let stopBase: (() => void) | null = null;
  /** The newest state, or unavailable, for a listener that comes after: a reset clears it (the next push replaces it). */
  let latest: AccountStateEvent | null = null;

  const fan = (e: AccountStateEvent): void => {
    latest = e.kind === 'reset' ? null : e;
    for (const l of [...listeners]) {
      try {
        l(e);
      } catch {
        // One listener's failure must not keep the others from hearing.
      }
    }
  };

  return {
    state(listener) {
      listeners.add(listener);
      if (stopBase === null) stopBase = base.state(fan);
      else if (latest !== null) {
        try {
          listener(latest);
        } catch {
          // The listener's own failure: nothing to do here.
        }
      }
      return () => {
        if (!listeners.delete(listener)) return;
        if (listeners.size === 0 && stopBase !== null) {
          const stop = stopBase;
          stopBase = null;
          latest = null;
          stop();
        }
      };
    },
  };
}

export const sharedAccountClient: AccountClient = createSharedAccountClient(accountClient);

/** What a tab knows of the account: the last view read, and whether the subscription is answering now. */
export interface SharedAccount {
  view: AccountView | undefined;
  available: boolean;
}

/** The shared account view for a tab: the last view stays through a lost connection or a silence, flagged unavailable. */
export function useSharedAccount(): SharedAccount {
  const [held, setHeld] = useState<SharedAccount>({ view: undefined, available: false });
  useEffect(
    () =>
      sharedAccountClient.state((e) => {
        if (e.kind === 'state') setHeld({ view: e.state, available: true });
        else setHeld((h) => (h.available ? { ...h, available: false } : h));
      }),
    [],
  );
  return held;
}
