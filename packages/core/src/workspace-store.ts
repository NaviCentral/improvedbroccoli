/**
 * The workspace: the page's open event and perp tabs (their order; an event tab's selected market, side and interval, a perp tab's interval; and
 * the tab in view), in `workspace.json` in the environment's folder. The safety of the file is `JsonFileStore`'s (the same as the watchlists' and the
 * settings'); what is here is the shape and the checks, which are the protocol's `parseWorkspace` (at most 10 tabs, tickers as the other stores take
 * them, one of the six intervals, a repeated event or perp dropped). A file that is there but not usable is damage, as in the other stores: it is kept
 * as `.bad` and the backups are tried. The page saves after each change, so the backups are refreshed at most once an hour (and at the
 * first save of a run), the version before being the one kept. A save that leaves no `.bak` (the first into an empty folder) gets one, this
 * very version, so a file that then vanishes is noticed (not mistaken for a first start), as the settings' is.
 * Errors the page may be told about are `WorkspaceError`s, whose messages are fixed phrases.
 */
import { parseWorkspace, type Workspace } from '@improvedbroccoli/protocol';
import { JsonFileStore, type StoreNotice } from './json-file-store';

const FILE_VERSION = 1;
/** A save refreshes the backups at most this often. */
const BACKUP_EVERY_MS = 60 * 60 * 1000;

export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

interface FileShape {
  version: number;
  /** Null until the owner has saved one: a first start has none. */
  workspace: Workspace | null;
}

export interface WorkspaceSnapshot {
  workspace: Workspace | null;
  notice?: StoreNotice;
}

const copyWorkspace = (w: Workspace | null): Workspace | null =>
  w
    ? {
        version: 1,
        // Each tab, with its own copies of its indicators' inputs and colours and of its detectors' switches (decision 55, 170b) when it has any.
        tabs: w.tabs.map((t) => ({
          ...t,
          ...(t.indicators ? { indicators: t.indicators.map((i) => ({ ...i, params: { ...i.params }, ...(i.colors ? { colors: { ...i.colors } } : {}) })) } : {}),
          ...(t.detectors ? { detectors: t.detectors.map((d) => ({ ...d })) } : {}),
        })),
        active: w.active,
        // The search history and the favorites (Kenning's decision 58), when the workspace has them.
        ...(w.history ? { history: w.history.map((e) => ({ ...e })) } : {}),
        ...(w.favorites ? { favorites: w.favorites.map((f) => ({ ...f })) } : {}),
        // The followed series (Kenning's decision 63), each with its own copy of the open events seen.
        ...(w.favoriteSeries ? { favoriteSeries: w.favoriteSeries.map((s) => ({ ...s, seen: s.seen ? [...s.seen] : null })) } : {}),
        // The starred perps (the owner, 2026-12-03), each its own object.
        ...(w.favoritePerps ? { favoritePerps: w.favoritePerps.map((p) => ({ ...p })) } : {}),
        // The two sort choices (Kenning's decision 63, point 5), when the workspace has them.
        ...(w.favoritesSort ? { favoritesSort: w.favoritesSort } : {}),
        ...(w.seriesSort ? { seriesSort: w.seriesSort } : {}),
        ...(w.favoritesOnly ? { favoritesOnly: w.favoritesOnly } : {}),
        // The side panel's state (decision 54), when the workspace has it, with its own copies of the folds and the sections' sizes.
        ...(w.panel ? { panel: { ...w.panel, ...(w.panel.closed ? { closed: [...w.panel.closed] } : {}), ...(w.panel.sizes ? { sizes: { ...w.panel.sizes } } : {}) } } : {}),
      }
    : null;

function parseFile(text: string): FileShape | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.version !== FILE_VERSION) return undefined;
  if (r.workspace === null) return { version: FILE_VERSION, workspace: null };
  const workspace = parseWorkspace(r.workspace);
  return workspace ? { version: FILE_VERSION, workspace } : undefined;
}

export interface WorkspaceStoreOptions {
  dir: string;
  log?: (line: string) => void;
  file?: string;
  readRetryMs?: number;
  renameFile?: (from: string, to: string) => Promise<void>;
  /** The time in ms (tests set it). */
  now?: () => number;
}

export class WorkspaceStore extends JsonFileStore<FileShape> {
  private lastBackup = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;

  constructor(o: WorkspaceStoreOptions) {
    super({
      dir: o.dir,
      file: o.file ?? 'workspace.json',
      empty: () => ({ version: FILE_VERSION, workspace: null }),
      parse: parseFile,
      copy: (d) => ({ version: d.version, workspace: copyWorkspace(d.workspace) }),
      fail: (message) => new WorkspaceError(message),
      unreadableMessage: 'the saved workspace could not be read',
      logPrefix: 'workspace',
      log: o.log,
      readRetryMs: o.readRetryMs,
      renameFile: o.renameFile,
      noticeWhenMainIsMissing: true,
    });
    this.now = o.now ?? Date.now;
  }

  get(): Promise<WorkspaceSnapshot> {
    return this.read(() => this.snapshot());
  }

  private snapshot(): WorkspaceSnapshot {
    return { workspace: copyWorkspace(this.data.workspace), ...(this.notice ? { notice: this.notice } : {}) };
  }

  /** Keeps a workspace (checked whole, as the validator does: a repeated event is dropped, anything else unusable is refused). */
  async save(workspace: Workspace): Promise<WorkspaceSnapshot> {
    let refreshed = false;
    let written = false;
    const saved = this.change(
      () => {
        const checked = parseWorkspace(workspace);
        if (!checked) throw new WorkspaceError('that workspace is not usable');
        this.data.workspace = checked;
        if (this.now() - this.lastBackup >= BACKUP_EVERY_MS) {
          this.backupDue = true;
          refreshed = true;
        }
      },
      () => {
        written = true;
        if (refreshed) this.lastBackup = this.now(); // counted once the change was written
        this.notice = undefined; // the owner's own workspace is on file now: a restore or an empty start is no longer the news
        return this.snapshot();
      },
    );
    // Asked for in the same turn as the change (next on the queue), and only if it was written; never throws (it logs a fixed phrase itself).
    const copied = this.copyMainToBackup({ onlyWhenNoBackup: true, when: () => written });
    const snapshot = await saved;
    await copied;
    return snapshot;
  }
}
