import type { ResetGroup, TriggerGroup } from './kill-switch';
import { isExchangeIndex } from './order-groups-file';

/**
 * Main's trigger and reset of an order group on Kalshi, for a press of the kill switch (its triggers and its resets) and the start-up reset (money path step 8a,
 * KaDesk's decision 30 point 5; decision 43; docs/stopping.md, "The kill switch"). Money-path code, guarded.
 *
 * Each call first looks up the group's exchange index (Kenning's decision 39: Kalshi's trigger and reset name it, and a group lives on one index), then asks the key
 * service for one signed call and answers the kill switch's two words: 'confirmed' once Kalshi has dealt with the group, 'retry' otherwise. An index that is
 * unknown, invalid or whose lookup throws is 'retry' with no call, never confirmed: the group stays held and the kill switch tries again. A 'not-found' confirms
 * because the call named the group's own saved index, so Kalshi has no such group there. **The margin group** (decision 52's 142a): an ID that
 * is the margin group main holds (`marginGroup`) goes to the key service's margin call instead, in the app's perps subaccount, with no
 * exchange index; it answers in the same words. The key service is looked up through a getter at call time, because a press can trigger before main has built it:
 * a key service that isn't there yet (or failed to start) is 'retry'. A signal that is already aborted is 'retry' with no call, and an abort while
 * the call is pending is 'retry' at once, so a call that never settles can't hold the kill switch's loop. Nothing here rejects, a logger that
 * throws harms nothing, and no log line carries a group ID.
 */

/** What this module uses of the key service (key-service.ts, `orderGroupCall`). It never rejects by contract; a rejection or a throw is treated as 'failed' anyway. */
export interface GroupCaller {
  orderGroupCall(
    action: 'trigger' | 'reset',
    orderGroupId: string,
    exchangeIndex: number,
    signal?: AbortSignal,
  ): Promise<'done' | 'not-found' | 'no-key' | 'failed'>;
  /** The margin group's trigger or reset in the app's perps subaccount (key-service.ts, `marginGroupCall`; decision 52's 142a). */
  marginGroupCall(action: 'trigger' | 'reset', orderGroupId: string, signal?: AbortSignal): Promise<'done' | 'not-found' | 'no-key' | 'failed'>;
}

type Action = 'trigger' | 'reset';

export function createOrderGroupCalls(o: {
  caller: () => GroupCaller | undefined;
  /** The exchange index main saved for a group: undefined when the group isn't held. */
  indexOf: (id: string) => number | undefined;
  /** The margin group main holds (decision 52's 142a), or undefined: its calls go to the margin route, with no exchange index. */
  marginGroup?: () => string | undefined;
  log: (line: string) => void;
}): {
  trigger: TriggerGroup;
  reset: ResetGroup;
} {
  /** A logger that throws harms nothing. */
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written is lost; nothing else depends on it
    }
  };

  /** True while the last call of this action found no key service: the line is written once until a call is made again, so a retry loop doesn't flood the log. */
  const loggedUnavailable: Record<Action, boolean> = { trigger: false, reset: false };

  /** True while the last call of this action found no valid index: written once until a call gets an index, like the line above. */
  const loggedNoIndex: Record<Action, boolean> = { trigger: false, reset: false };

  const run =
    (action: Action) =>
    (id: string, signal: AbortSignal): Promise<'confirmed' | 'retry'> =>
      new Promise((resolve) => {
        let settled = false;
        let listening = false;
        const onAbort = (): void => finish('retry');
        const finish = (result: 'confirmed' | 'retry'): void => {
          if (settled) return;
          settled = true;
          if (listening) {
            try {
              signal.removeEventListener('abort', onAbort);
            } catch {
              // nothing is waiting on the listener any more
            }
          }
          resolve(result);
        };
        try {
          if (signal.aborted) return finish('retry');

          // The margin group (decision 52's 142a): no exchange index; a getter that throws counts as none.
          let margin = false;
          try {
            margin = o.marginGroup !== undefined && o.marginGroup() === id;
          } catch {
            margin = false;
          }
          let index: number | undefined;
          if (!margin) {
            try {
              index = o.indexOf(id);
            } catch {
              index = undefined;
            }
            if (!isExchangeIndex(index)) {
              if (!loggedNoIndex[action]) {
                loggedNoIndex[action] = true;
                log(`order group ${action}: the group's exchange index is not known`);
              }
              return finish('retry');
            }
            loggedNoIndex[action] = false;
          }
          const label = margin ? 'margin group' : 'order group';

          let caller: GroupCaller | undefined;
          try {
            caller = o.caller();
          } catch {
            caller = undefined;
          }
          if (!caller) {
            if (!loggedUnavailable[action]) {
              loggedUnavailable[action] = true;
              log(`order group ${action}: the keys are not available yet`);
            }
            return finish('retry');
          }
          loggedUnavailable[action] = false;

          signal.addEventListener('abort', onAbort, { once: true });
          listening = true;

          let pending: Promise<unknown>;
          try {
            pending = Promise.resolve(margin ? caller.marginGroupCall(action, id, signal) : caller.orderGroupCall(action, id, index as number, signal));
          } catch {
            return finish('retry');
          }
          pending.then(
            (answer) => {
              if (settled) return;
              if (answer === 'done') return finish('confirmed');
              if (answer === 'not-found') {
                // Kalshi no longer has the group, so nothing in it can rest or be placed in it: that counts as confirmed.
                log(`${label} ${action}: Kalshi no longer has the group; counted as confirmed`);
                return finish('confirmed');
              }
              // 'no-key', 'failed' and anything unknown
              finish('retry');
            },
            () => finish('retry'),
          );
        } catch {
          finish('retry');
        }
      });

  return { trigger: run('trigger'), reset: run('reset') };
}
