/**
 * The ladder's last answers, kept outside the component. The component's state holds an answer but not when it was read; this cache
 * holds the read time that `readDue` needs, so a switch back to an earlier event doesn't call Kalshi again within the interval, and a
 * key that changes and comes back paints its last answer at once. One cache per kind of read, keyed by the read's key (event and
 * series); the interval rule is `readDue`.
 */
import { emptyHeld, type Held, type LastRead } from './ladder-model';

/** How many keys a cache keeps; the oldest read is dropped past it. */
export const LADDER_CACHE_CAP = 20;

/** A key's last answer and error (as `landed` keeps them) and when its read ended. */
export interface CacheEntry<T> {
  value: T | undefined;
  error: string;
  at: number;
}

export type LadderCache<T> = Map<string, CacheEntry<T>>;

/**
 * Records a read's end for `key`: an answer replaces the entry; a failure keeps the earlier answer for the same key and records the
 * message, as `landed` does. The key becomes the newest, and past `cap` keys the oldest are dropped.
 */
export function cacheLanded<T>(cache: LadderCache<T>, key: string, result: { value: T } | { error: string }, nowMs: number, cap = LADDER_CACHE_CAP): void {
  const before = cache.get(key);
  const entry: CacheEntry<T> = 'error' in result ? { value: before?.value, error: result.error, at: nowMs } : { value: result.value, error: '', at: nowMs };
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > cap) cache.delete(cache.keys().next().value as string);
}

/** What the cache holds for `key` as a held answer: nothing, for a key with no entry or none in view. */
export function cacheHeld<T>(cache: LadderCache<T>, key: string | undefined): Held<T> {
  const entry = key === undefined ? undefined : cache.get(key);
  return entry === undefined ? emptyHeld<T>(key) : { key, value: entry.value, error: entry.error };
}

/** When the key's read last ended, for `readDue`; nothing for a key the cache doesn't hold. */
export function cacheLastRead<T>(cache: LadderCache<T>, key: string | undefined): LastRead | undefined {
  const entry = key === undefined ? undefined : cache.get(key);
  return entry === undefined || key === undefined ? undefined : { key, at: entry.at };
}
