/**
 * The owner's positions by market, from the page's one shared account view (shell/shared-account.ts), for the ladder and the grid of
 * an event tab. `enabled` false subscribes to nothing. Null while the view isn't read (before the first push, after a reset, or while it is
 * unavailable): the columns then show the dash rather than a position that may be old.
 */
import type { AccountPosition } from '@improvedbroccoli/protocol';
import { useEffect, useState } from 'react';
import { positionsByTicker } from './owner-position';
import { sharedAccountClient } from './shell/shared-account';

export function useOwnerPositions(enabled: boolean): ReadonlyMap<string, AccountPosition> | null {
  const [positions, setPositions] = useState<ReadonlyMap<string, AccountPosition> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const stop = sharedAccountClient.state((e) => setPositions(e.kind === 'state' ? positionsByTicker(e.state.positions) : null));
    return () => {
      stop();
      setPositions(null);
    };
  }, [enabled]);
  return enabled ? positions : null;
}
