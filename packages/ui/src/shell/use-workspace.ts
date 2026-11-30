/**
 * The page's workspace: loaded once from the core (`getWorkspace`), kept as the workspace model's state, and saved (`saveWorkspace`)
 * SAVE_DELAY_MS after the last change. Nothing is saved before the load has answered, so a page that hasn't read the saved tabs can't
 * overwrite them; a load that fails is asked again after LOAD_RETRY_MS.
 */
import type { Workspace } from '@improvedbroccoli/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Timers } from '../data-port';
import { getWorkspace, isCancelled, saveWorkspace } from '../data';
import type { Pending, WorkspaceReply } from '../data-client';
import { initialWorkspace, toSaved, type WorkspaceState } from '../workspace/workspace-model';

export const SAVE_DELAY_MS = 500;
export const LOAD_RETRY_MS = 3000;

export interface WorkspaceRequests {
  getWorkspace(): Pending<WorkspaceReply>;
  saveWorkspace(workspace: Workspace): Pending<void>;
}

export interface WorkspaceSync {
  start(): void;
  /** The workspace as it is now (only the saved part matters); saved SAVE_DELAY_MS after the last call, if it differs from what was last loaded or saved. */
  change(workspace: Workspace): void;
  /** Sends a pending save now; settles when the core has answered it and any save already sent (or they failed), at once when nothing is pending or sent. */
  flush(): Promise<void>;
  stop(): void;
}

const EMPTY: Workspace = { version: 1, tabs: [], active: null };

export function createWorkspaceSync(requests: WorkspaceRequests, timers: Timers, onLoaded: (saved: Workspace | null) => void): WorkspaceSync {
  let stopped = false;
  let loaded = false;
  let lastJson = '';
  let pending: Workspace | null = null;
  let saveTimer: unknown = null;
  let retryTimer: unknown = null;
  let loading: Pending<WorkspaceReply> | null = null;
  /** The save last sent and not yet answered. */
  let inFlight: Promise<void> | null = null;

  const load = (): void => {
    loading = requests.getWorkspace();
    loading.promise.then(
      (reply) => {
        if (stopped) return;
        loaded = true;
        lastJson = JSON.stringify(reply.workspace ?? EMPTY);
        onLoaded(reply.workspace);
      },
      (err: unknown) => {
        if (stopped || isCancelled(err)) return;
        retryTimer = timers.setTimeout(() => {
          retryTimer = null;
          if (!stopped) load();
        }, LOAD_RETRY_MS);
      },
    );
  };

  const save = (): Promise<void> => {
    saveTimer = null;
    const w = pending;
    pending = null;
    if (!w || stopped) return Promise.resolve();
    const json = JSON.stringify(w);
    if (json === lastJson) return Promise.resolve();
    lastJson = json;
    const sent: Promise<void> = requests.saveWorkspace(w).promise.catch(() => {
      // Not kept: the next change saves again (the file keeps the last one that was).
      if (lastJson === json) lastJson = '';
    });
    inFlight = sent;
    void sent.then(() => {
      if (inFlight === sent) inFlight = null;
    });
    return sent;
  };

  return {
    start: load,
    change(workspace) {
      if (!loaded || stopped) return;
      pending = workspace;
      if (saveTimer !== null) timers.clearTimeout(saveTimer);
      saveTimer = timers.setTimeout(() => void save(), SAVE_DELAY_MS);
    },
    flush() {
      if (saveTimer !== null) timers.clearTimeout(saveTimer);
      // A save already sent (by the timer) is waited for too: the window must not close before the core has answered it.
      const earlier = inFlight;
      const now = save();
      return earlier === null ? now : Promise.all([earlier, now]).then(() => undefined);
    },
    stop() {
      stopped = true;
      loading?.cancel();
      if (saveTimer !== null) timers.clearTimeout(saveTimer);
      if (retryTimer !== null) timers.clearTimeout(retryTimer);
      saveTimer = retryTimer = null;
    },
  };
}

const globalTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface WorkspaceHandle {
  ws: WorkspaceState;
  /** False until the saved tabs have been read: the page holds only the Account tab, and a pick waits. */
  ready: boolean;
  /** The newest state, even within one event handler (a pick then a select see each other). */
  get(): WorkspaceState;
  set(next: WorkspaceState): void;
  /** Sends a pending save at once. */
  flush(): Promise<void>;
}

let activeSync: WorkspaceSync | null = null;

/** Sends the open workspace's pending save at once (the window is about to close); settles when it is answered. */
export function flushWorkspace(): Promise<void> {
  return activeSync ? activeSync.flush() : Promise.resolve();
}

export function useWorkspace(): WorkspaceHandle {
  const [state, setState] = useState<{ ws: WorkspaceState; ready: boolean }>(() => ({ ws: initialWorkspace(null), ready: false }));
  const latest = useRef(state.ws);
  const sync = useRef<WorkspaceSync | null>(null);

  useEffect(() => {
    const s = createWorkspaceSync({ getWorkspace, saveWorkspace }, globalTimers, (saved) => {
      const ws = initialWorkspace(saved);
      latest.current = ws;
      setState({ ws, ready: true });
    });
    sync.current = s;
    activeSync = s;
    s.start();
    return () => {
      s.stop();
      sync.current = null;
      if (activeSync === s) activeSync = null;
    };
  }, []);

  useEffect(() => {
    if (state.ready) sync.current?.change(toSaved(state.ws));
  }, [state]);

  const get = useCallback(() => latest.current, []);
  const set = useCallback((next: WorkspaceState) => {
    latest.current = next;
    setState((s) => (s.ready ? { ws: next, ready: true } : s));
  }, []);
  const flush = useCallback(() => sync.current?.flush() ?? Promise.resolve(), []);
  return { ws: state.ws, ready: state.ready, get, set, flush };
}
