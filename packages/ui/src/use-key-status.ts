import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyStatus, KeysApi } from '@improvedbroccoli/protocol';
import { followKeyStatus, type KeyStatusFollower } from './follow-key-status';

/**
 * The keys' status as the page knows it, kept by `followKeyStatus`. `null` is "no status": the bridge has no `keys`, main didn't accept
 * the request, it failed, or the page couldn't subscribe to changes. `recheck` reads it again. The third value, `getLatest`, is the newest applied status (it can be ahead of the rendered one).
 */
export function useKeyStatus(keys: KeysApi | undefined): [KeyStatus | null, (s: KeyStatus) => void, () => void, () => KeyStatus | null] {
  const [status, setStatus] = useState<KeyStatus | null>(null);
  // The latest status as applied, which can be ahead of what has rendered: kept here, where a status is applied, never during render.
  const latest = useRef<KeyStatus | null>(null);
  const apply = useCallback((s: KeyStatus) => {
    latest.current = s;
    setStatus(s);
  }, []);
  const getLatest = useCallback(() => latest.current, []);
  const follower = useRef<KeyStatusFollower | null>(null);
  useEffect(() => {
    if (!keys) return undefined;
    const f = followKeyStatus(keys, apply);
    follower.current = f;
    return () => {
      f.stop();
      if (follower.current === f) follower.current = null;
    };
  }, [keys, apply]);
  const recheck = useCallback(() => {
    void follower.current?.recheck();
  }, []);
  return [status, apply, recheck, getLatest];
}
