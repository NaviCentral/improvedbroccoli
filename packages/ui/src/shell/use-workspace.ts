/**
 * The page's workspace: loaded once from the core (`getWorkspace`), kept as the workspace model's state, and saved (`saveWorkspace`)
 * SAVE_DELAY_MS after the last change. Nothing is saved before the load has answered, so a page that hasn't read the saved tabs can't
 * overwrite them; a load that fails is asked again after LOAD_RETRY_MS.
 *
 * The fresh start (decision 54's 168a): when the load answers that no workspace was ever saved, the core's list of perps is asked once in the
 * page's life, and its first active perp opens in a tab of its own, in view, as a search pick of it would, and is saved as any change is
 * (`freshStart` decides). The saved workspace wins whenever there is one; a tab the owner opened or picked before the list answered wins too;
 * a list that fails or holds no active perp leaves the page on the Account tab, quietly. No ticker is written here: the core's list names it.
 *
 * Two windows, one workspace (decision 54's 167a; `window-link.ts`): the main window's page loads and saves as above and posts the workspace
 * on every change and when the side panel's pop-out asks; the pop-out's page loads and saves nothing, takes what the main window posts (it
 * isn't ready until the first arrives) and posts its own changes, which the main window takes, saves and posts back, so when both changed
 * at once both end on the main window's state. The pop-out never posts back what it took. A pop-out change that arrives while the main
 * window's page is still loading (it reloaded) is dropped: its load then posts what the core held. The fresh start is the main window's.
 * The main window also tells the pop-out when its settings change, and the pop-out reads them again.
 */
import type { DataPage, PerpHit, Workspace } from '@improvedbroccoli/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Timers } from '../data-port';
import { getPerpList, getWorkspace, isCancelled, saveWorkspace } from '../data';
import type { Pending, WorkspaceReply } from '../data-client';
import { appSettings } from '../app-settings';
import { initialWorkspace, pick, toSaved, withGrid, type WorkspaceState } from '../workspace/workspace-model';
import { windowLink, type LinkMessage } from './window-link';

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

/**
 * `onLoaded` is told the saved workspace (null: none), once, and whether this is a fresh start: no workspace was ever saved. A file that was
 * saved but couldn't be read (`started-empty`) answers null too, and is not a fresh start.
 */
export function createWorkspaceSync(requests: WorkspaceRequests, timers: Timers, onLoaded: (saved: Workspace | null, fresh: boolean) => void): WorkspaceSync {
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
        onLoaded(reply.workspace, reply.workspace === null && reply.notice === undefined);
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

export interface FreshStartInput {
  /** The load answered that no workspace was ever saved. */
  fresh: boolean;
  /** The workspace's `seq` when the load answered: every pick, select, step and reopen since has moved it on. */
  loadedSeq: number;
  /** The workspace as it is when the list answers. */
  now: WorkspaceState;
  /** The core's list of perps, in its order (active ones first); null when it failed or never answered. */
  perps: readonly PerpHit[] | null;
}

/**
 * The fresh start's decision (decision 54's 168a): the workspace with the first active perp of the core's list opened in a new tab and in view,
 * as a search pick of it would open it; or null, to leave the page as it is. Null unless this is a fresh start, the list answered, and the owner
 * has opened or picked no tab since the load (only the Account tab is open, and `seq` hasn't moved); null too for a list with no active perp.
 */
export function freshStart(o: FreshStartInput): WorkspaceState | null {
  if (!o.fresh || o.perps === null) return null;
  if (o.now.seq !== o.loadedSeq || o.now.tabs.some((t) => t.kind !== 'account')) return null;
  const first = o.perps.find((p) => p.status === 'active');
  if (!first) return null;
  // With only the Account tab open, a pick opens a new tab whatever the owner's pick mode (the Account tab is never replaced), and nothing is at stake.
  const r = pick(o.now, { perpTicker: first.ticker }, 'new', false, () => null);
  return r.outcome.kind === 'opened' ? r.ws : null;
}

/** Set once the fresh start has been decided (the list answered or failed): once in the page's life, whatever mounts the hook again. */
let freshStartDecided = false;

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

export function useWorkspace(windowKind: DataPage = 'main'): WorkspaceHandle {
  const [state, setState] = useState<{ ws: WorkspaceState; ready: boolean }>(() => ({ ws: initialWorkspace(null), ready: false }));
  const latest = useRef(state.ws);
  const ready = useRef(false);
  const sync = useRef<WorkspaceSync | null>(null);

  const get = useCallback(() => latest.current, []);
  /** A change made in this window: kept, and posted to the other window once ready. */
  const set = useCallback((changed: WorkspaceState) => {
    // The grid kept true at every change (decision 60: the tab in view among its cells, a closed one's cell filled).
    const next = withGrid(latest.current, changed);
    latest.current = next;
    setState((s) => (s.ready ? { ws: next, ready: true } : s));
    if (ready.current) windowLink()?.post({ kind: 'workspace', ws: next });
  }, []);
  /** The workspace as this window has it now, kept and in view; `post` sends it to the other window too. */
  const adopt = useCallback((ws: WorkspaceState, post: boolean) => {
    latest.current = ws;
    ready.current = true;
    setState({ ws, ready: true });
    if (post) windowLink()?.post({ kind: 'workspace', ws });
  }, []);

  // The link to the other window. The main window answers the pop-out's ask, takes its changes once its own load has answered (and posts them
  // back), and tells it of a settings change; the pop-out asks as it starts, takes the main window's workspace, and reads the settings again.
  useEffect(() => {
    const link = windowLink();
    if (!link) return undefined;
    const off = link.listen((m: LinkMessage) => {
      if (windowKind === 'main') {
        if (m.kind === 'ask' && ready.current) link.post({ kind: 'workspace', ws: latest.current });
        else if (m.kind === 'workspace' && ready.current) adopt(m.ws, true);
      } else if (m.kind === 'workspace') adopt(m.ws, false);
      else if (m.kind === 'settings') appSettings.reload();
    });
    let offSettings: (() => void) | undefined;
    if (windowKind === 'panel') link.post({ kind: 'ask' });
    else {
      let last = appSettings.getSnapshot().settings;
      offSettings = appSettings.subscribe(() => {
        const now = appSettings.getSnapshot().settings;
        if (now !== last) link.post({ kind: 'settings' });
        last = now;
      });
    }
    return () => {
      offSettings?.();
      off();
    };
  }, [windowKind, adopt]);

  useEffect(() => {
    // The pop-out loads and saves nothing: the main window's page does.
    if (windowKind === 'panel') return undefined;
    let stopped = false;
    let listing: Pending<PerpHit[]> | null = null;
    const s = createWorkspaceSync({ getWorkspace, saveWorkspace }, globalTimers, (saved, fresh) => {
      const ws = initialWorkspace(saved);
      // Posted too: a pop-out already open (this page reloaded) follows the workspace as read.
      adopt(ws, true);
      if (!fresh || freshStartDecided) return;
      // The fresh start: the list is asked now, and decided on when it answers, against the workspace as it is then.
      const decide = (perps: PerpHit[] | null): void => {
        if (stopped) return;
        freshStartDecided = true;
        const next = freshStart({ fresh, loadedSeq: ws.seq, now: latest.current, perps });
        if (next) set(next);
      };
      listing = getPerpList();
      listing.promise.then(decide, (err: unknown) => {
        if (!isCancelled(err)) decide(null);
      });
    });
    sync.current = s;
    activeSync = s;
    s.start();
    return () => {
      stopped = true;
      listing?.cancel();
      s.stop();
      sync.current = null;
      if (activeSync === s) activeSync = null;
    };
  }, [windowKind, set, adopt]);

  useEffect(() => {
    if (state.ready) sync.current?.change(toSaved(state.ws));
  }, [state]);

  const flush = useCallback(() => sync.current?.flush() ?? Promise.resolve(), []);
  return { ws: state.ws, ready: state.ready, get, set, flush };
}
