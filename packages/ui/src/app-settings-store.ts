/**
 * The settings as the page holds them: one copy, read by the theme and the panels that size their figures by the settings.
 * The core owns the data (`settings.json`); this holds what it last said and changes it only through the core's answers. It takes the
 * calls as `api` (so it is tested without the data channel), only the latest load counts, and a failed load is asked again (soon at
 * first, then every 10 seconds).
 */
import { DEFAULT_SETTINGS, type AppSettings } from '@improvedbroccoli/protocol';

interface Reply {
  settings: AppSettings;
  notice?: 'restored-from-backup' | 'started-empty';
}

export interface SettingsApi {
  load(): Promise<Reply>;
  save(settings: AppSettings): Promise<Reply>;
}

export interface AppSettingsSnapshot {
  /** `loading`: not answered yet; `ready`; `failed`: the last load failed (the defaults are shown until it works). */
  state: 'loading' | 'ready' | 'failed';
  settings: AppSettings;
  /** The saved file could not be used as it was. */
  notice: 'restored-from-backup' | 'started-empty' | null;
  /** The last request that failed, in the core's fixed words (cleared by the next that works). */
  error: string;
}

const EMPTY: AppSettingsSnapshot = { state: 'loading', settings: DEFAULT_SETTINGS, notice: null, error: '' };
/** A failed load is asked again after 0.5 s, 1 s, 2 s, 4 s and then every 10 s (the core may still be starting when the page first asks). */
const RETRY_FIRST_MS = 500;
const RETRY_MAX_MS = 10_000;

export interface AppSettingsStore {
  getSnapshot(): AppSettingsSnapshot;
  subscribe(listener: () => void): () => void;
  /** Asks the core for the settings if that has not been done (or the last attempt failed). */
  ensureLoaded(): void;
  /** Asks again (the core was replaced): the answer to a load still in flight is dropped. */
  reload(): void;
  /** Saves new settings; resolves with the core's words if it refused (or 'settings not read yet' before they were read), undefined if they were kept. */
  save(settings: AppSettings): Promise<string | undefined>;
}

export function createAppSettingsStore(api: SettingsApi, options: { retryMs?: number } = {}): AppSettingsStore {
  let snapshot: AppSettingsSnapshot = EMPTY;
  let loading = false;
  let generation = 0;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const set = (next: AppSettingsSnapshot): void => {
    snapshot = next;
    for (const l of listeners) l();
  };
  const adopt = (r: Reply): void => {
    clearTimeout(retry);
    failures = 0;
    set({ state: 'ready', settings: r.settings, notice: r.notice ?? null, error: '' });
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
        set({ ...snapshot, state: 'failed', error: words(err) });
        const wait = options.retryMs ?? Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** failures);
        failures += 1;
        retry = setTimeout(() => {
          if (snapshot.state === 'failed' && !loading) load();
        }, wait);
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
    async save(settings) {
      // Before the settings are read the page holds only the defaults: a save from them would overwrite every setting the core holds.
      if (snapshot.state !== 'ready') {
        const message = 'settings not read yet';
        set({ ...snapshot, error: message });
        return message;
      }
      try {
        const reply = await api.save(settings);
        // A load still in flight asked before this save was answered: its reply may hold the older settings, so it is dropped.
        generation += 1;
        loading = false;
        adopt(reply);
        return undefined;
      } catch (err) {
        const message = words(err);
        set({ ...snapshot, error: message });
        return message;
      }
    },
  };
}
