import type { MainToCore } from '@improvedbroccoli/protocol';
import type { OrderGroupsHolder } from './order-groups-holder';

/**
 * The margin group a core may not yet know (the owner's 96a; docs/perps-gateway.md, "For 5e and step 6"). While main hasn't read its order
 * groups file, the core's `init` says the margin group is unknown, and the core makes none: a group it made then would be kept over the
 * file's, and the file's group's resting entries would be missed. Once the holder has read the file, the core whose `init` said unknown is
 * sent one `margin-group-known` with the group main holds, or none.
 *
 * At each fork main asks `knownNow` and builds `init` from the answer, then reports the fork with `forked`. The holder's status listener
 * calls `onHolderStatus`. The message goes only to the core whose `init` said unknown, only while it is still the running core, and once.
 * It waits while the margin group main holds is waiting for its save (in flight, or failed and retried): "none" then would have the core
 * make another. A core that is gone by then is told nothing; the next one's `init` follows the rule afresh.
 *
 * Fail closed: a holder that is missing or throws counts as unknown. Nothing here throws. Every log line is a fixed phrase, never a group ID.
 */
export interface MarginGroupKnown {
  /** Whether the margin group is known now, for the `init` of the core being forked: true only when the holder says exactly true. */
  knownNow(): boolean;
  /** The core just forked, and whether its `init` carried the margin group (`known`) or said unknown. Replaces any earlier core. */
  forked(core: unknown, known: boolean): void;
  /** The holder's status changed: sends `margin-group-known` to the waiting core once the margin group is known and settled. */
  onHolderStatus(): void;
}

export type MarginGroupKnownMessage = Extract<MainToCore, { type: 'margin-group-known' }>;

export function createMarginGroupKnown(o: {
  /** The holder, looked up at each call; undefined until it is built. */
  holder: () => Pick<OrderGroupsHolder, 'marginGroupKnown' | 'marginGroup' | 'savedMarginGroup'> | undefined;
  /** The core running now (the supervisor's `current`). */
  current: () => unknown;
  /** Sends to the core running now. */
  send: (m: MarginGroupKnownMessage) => void;
  log: (line: string) => void;
}): MarginGroupKnown {
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a logger that throws changes nothing
    }
  };
  /** The core whose `init` said unknown and that hasn't been told yet; undefined when none waits. */
  let waiting: unknown;
  let hasWaiting = false;

  const known = (): boolean => {
    try {
      return o.holder()?.marginGroupKnown() === true;
    } catch {
      log('order groups: whether the margin group is known could not be read; taken as unknown');
      return false;
    }
  };

  /**
   * Whether the margin group held is the one saved: no set in flight and none waiting for its retry. A fork while one is (a core restarted
   * mid-save) counts as unknown too, so that core waits for `margin-group-known` instead of making another group (the owner's 96a: while
   * main can't say what it durably holds, the core waits).
   */
  const settled = (): boolean => {
    try {
      const h = o.holder();
      const held = h?.marginGroup();
      const saved = h?.savedMarginGroup();
      return held === saved && (saved === undefined || typeof saved === 'string');
    } catch {
      log('order groups: the margin group could not be read; taken as unknown');
      return false;
    }
  };

  return {
    knownNow: () => known() && settled(),
    forked(core, isKnown) {
      hasWaiting = isKnown !== true;
      waiting = hasWaiting ? core : undefined;
    },
    onHolderStatus() {
      if (!hasWaiting || !known()) return;
      let current: unknown;
      try {
        current = o.current();
      } catch {
        current = undefined;
      }
      if (current !== waiting) {
        // that core is gone; the next one's `init` carries the margin group
        hasWaiting = false;
        waiting = undefined;
        return;
      }
      let held: unknown;
      let saved: unknown;
      try {
        const h = o.holder();
        held = h?.marginGroup();
        saved = h?.savedMarginGroup();
      } catch {
        log('order groups: the margin group could not be read; the core keeps waiting');
        return;
      }
      // one waiting for its save, or one that isn't a string: wait for the next status (never "none" in doubt)
      if (held !== saved || (saved !== undefined && typeof saved !== 'string')) return;
      hasWaiting = false;
      waiting = undefined;
      const m: MarginGroupKnownMessage = saved === undefined ? { type: 'margin-group-known' } : { type: 'margin-group-known', id: saved };
      try {
        o.send(m);
        log('order groups: the margin group is known now; the core is told');
      } catch {
        log('order groups: the core could not be told the margin group is known');
      }
    },
  };
}
