/**
 * The page's followed series: the one shared store (`followed-store.ts`) wired to the data channel, and the hook the
 * follow toggles use. It asks the core when first used and again when the core is replaced.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { followedLoad, followedSet, onCoreReset } from './data';
import { createFollowedStore, type FollowedSnapshot } from './followed-store';
import { RequestFailed } from './request-client';

export const followed = createFollowedStore(
  {
    load: () => followedLoad().promise,
    set: (seriesTicker, follow) => followedSet(seriesTicker, follow).promise,
  },
  // A set that failed any other way (a timeout, a lost connection) may still have been applied by the core: the store reads the list again.
  { isRefusal: (err) => err instanceof RequestFailed && err.reason === 'refused' },
);

// The core was replaced: what it said before is old.
onCoreReset(() => followed.reload());

export function useFollowed(): FollowedSnapshot {
  useEffect(() => followed.ensureLoaded(), []);
  return useSyncExternalStore(followed.subscribe, followed.getSnapshot);
}
