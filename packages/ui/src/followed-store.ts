/**
 * The followed series as the page holds them: one copy, shared by every follow toggle (the Ladder's and the
 * Track record panel's), so following in one is seen in the other. The core owns the data (`followed-series.json`); this holds what it
 * last said and changes it only through the core's answers. It takes the calls as `api`, so it is tested without the data
 * channel, and `followed.ts` wires it to the real one.
 */
import type { FollowedSeries } from '@improvedbroccoli/protocol';

interface Reply {
  series: FollowedSeries[];
  limit: number;
  notice?: 'restored-from-backup' | 'started-empty';
}

export interface FollowedApi {
  load(): Promise<Reply>;
  set(seriesTicker: string, follow: boolean): Promise<Reply>;
}

export interface FollowedSnapshot {
  /** `loading`: not answered yet; `ready`; `failed`: the last load failed (the series shown, if any, are old). */
  state: 'loading' | 'ready' | 'failed';
  series: FollowedSeries[];
  /** How many series may be followed. */
  limit: number;
  /** The saved file could not be used as it was. */
  notice: 'restored-from-backup' | 'started-empty' | null;
  /** The last load that failed, in the core's words (cleared by the next that works). */
  error: string;
}

const EMPTY: FollowedSnapshot = { state: 'loading', series: [], limit: 200, notice: null, error: '' };

export interface FollowedStore {
  getSnapshot(): FollowedSnapshot;
  subscribe(listener: () => void): () => void;
  /** Asks the core for the series if that has not been done (or the last attempt failed). */
  ensureLoaded(): void;
  /** Asks again (the core was replaced): the answer to a load still in flight is dropped, this one counts. */
  reload(): void;
  /** Follows or unfollows a series. Resolves with the core's reason when it refused (the limit), undefined when it worked. */
  set(seriesTicker: string, follow: boolean): Promise<string | undefined>;
}

/** Whether `snapshot` has `seriesTicker` followed. */
export function isFollowed(snapshot: FollowedSnapshot, seriesTicker: string | undefined): boolean {
  return seriesTicker !== undefined && snapshot.series.some((s) => s.seriesTicker === seriesTicker);
}

/** While a load keeps failing it is asked again this often (the saved file may be busy for a while). */
const RETRY_MS = 10_000;

export interface FollowedStoreOptions {
  retryMs?: number;
  /**
   * Whether a failed `set` is the core's own refusal (it answered and changed nothing). The core does not stop a follow it has begun,
   * so any other failure (a timeout, a lost connection) may still have been applied: the store then reads the list again. When absent,
   * no failure counts as a non-refusal and the list is not read again.
   */
  isRefusal?: (err: unknown) => boolean;
}

export function createFollowedStore(api: FollowedApi, options: FollowedStoreOptions = {}): FollowedStore {
  let snapshot: FollowedSnapshot = EMPTY;
  let loading = false;
  /** Which load the answer in hand belongs to: only the latest counts (one begun before a core replacement or a change is old by the time it answers). */
  let generation = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: FollowedSnapshot): void => {
    snapshot = next;
    for (const l of listeners) l();
  };
  const adopt = (r: Reply): void => {
    clearTimeout(retry);
    publish({ state: 'ready', series: r.series, limit: r.limit, notice: r.notice ?? null, error: '' });
  };
  const words = (err: unknown): string => (err instanceof Error ? err.message : 'the request failed');

  const load = (): void => {
    const mine = ++generation;
    loading = true;
    clearTimeout(retry);
    api.load().then(
      (r) => {
        if (mine !== generation) return;
        loading = false;
        adopt(r);
      },
      (err: unknown) => {
        if (mine !== generation) return;
        loading = false;
        publish({ ...snapshot, state: 'failed', error: words(err) });
        retry = setTimeout(() => {
          if (snapshot.state === 'failed' && !loading) load();
        }, options.retryMs ?? RETRY_MS);
      },
    );
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    ensureLoaded() {
      if (snapshot.state !== 'ready' && !loading) load();
    },
    reload: load,
    async set(seriesTicker, follow) {
      try {
        const reply = await api.set(seriesTicker, follow);
        // This answer is newer than any load still in flight, which would otherwise land after it and put the old list back.
        generation++;
        loading = false;
        adopt(reply);
        return undefined;
      } catch (err) {
        // A refusal leaves the series as they were; the caller shows the reason next to its own toggle.
        // Any other failure may have been applied by the core after the page stopped waiting: read the list again (the latest load counts).
        if (options.isRefusal !== undefined && !options.isRefusal(err)) load();
        return words(err);
      }
    },
  };
}
