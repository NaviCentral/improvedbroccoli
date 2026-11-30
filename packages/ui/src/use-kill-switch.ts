import { useCallback, useEffect, useRef, useState } from 'react';
import type { KillSwitchApi, KillSwitchState } from '@improvedbroccoli/protocol';
import { followKillSwitch, type KillSwitchFollower } from './follow-kill-switch';
import { onWindowFocus } from './window-focus';

/**
 * The kill switch's state from main, kept by `followKillSwitch`: null while unknown (not yet answered, main didn't answer, or no usable kill
 * switch in the bridge: `api` undefined). `refresh` reads it again and resolves to the state as known afterwards.
 */
export function useKillSwitch(api: KillSwitchApi | undefined): { state: KillSwitchState | null; refresh: () => Promise<KillSwitchState | null> } {
  const [state, setState] = useState<KillSwitchState | null>(null);
  const follower = useRef<KillSwitchFollower | null>(null);
  useEffect(() => {
    if (!api) return undefined;
    const f = followKillSwitch(api, setState, onWindowFocus);
    follower.current = f;
    return () => {
      f.stop();
      if (follower.current === f) follower.current = null;
    };
  }, [api]);
  const refresh = useCallback(() => follower.current?.refresh() ?? Promise.resolve(null), []);
  return { state, refresh };
}
