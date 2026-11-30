/**
 * The settings: the few numbers the owner can change in the settings dialog, in `settings.json` in the data folder. The
 * safety of the file is `JsonFileStore`'s (the same as the watchlists'); what is here is the shape and the checks.
 * A file that is there but has a setting that is not usable is damage, as in the other stores: it is kept as `.bad` and the backups
 * are tried. Errors the UI may be told about are `SettingsError`s, whose messages are fixed phrases.
 */
import { readdir } from 'node:fs/promises';
import { DEFAULT_SETTINGS, parseSettings, type AppSettings } from '@improvedbroccoli/protocol';
import { JsonFileStore, type StoreNotice } from './json-file-store';

const FILE_VERSION = 1;

export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsError';
  }
}

interface FileShape {
  version: number;
  settings: AppSettings;
}

/** A copy that shares nothing with the original (the grid's columns are a list). */
function copySettings(s: AppSettings): AppSettings {
  return { ...s, gridColumns: s.gridColumns === null ? null : [...s.gridColumns] };
}

export interface SettingsSnapshot {
  settings: AppSettings;
  notice?: StoreNotice;
}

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
  const settings = parseSettings(r.settings);
  return settings ? { version: FILE_VERSION, settings } : undefined;
}

export interface SettingsStoreOptions {
  dir: string;
  log?: (line: string) => void;
  file?: string;
  readRetryMs?: number;
  renameFile?: (from: string, to: string) => Promise<void>;
  /** The folder's listing (tests make it fail). */
  listFolder?: (dir: string) => Promise<string[]>;
}

export class SettingsStore extends JsonFileStore<FileShape> {
  private readonly folder: string;
  private readonly name: string;
  private readonly listFolder: (dir: string) => Promise<string[]>;

  constructor(o: SettingsStoreOptions) {
    super({
      dir: o.dir,
      file: o.file ?? 'settings.json',
      empty: () => ({ version: FILE_VERSION, settings: { ...DEFAULT_SETTINGS } }),
      parse: parseFile,
      copy: (d) => ({ version: d.version, settings: copySettings(d.settings) }),
      fail: (message) => new SettingsError(message),
      unreadableMessage: 'the saved settings could not be read',
      logPrefix: 'settings',
      log: o.log,
      readRetryMs: o.readRetryMs,
      renameFile: o.renameFile,
      noticeWhenMainIsMissing: true,
    });
    this.folder = o.dir;
    this.name = o.file ?? 'settings.json';
    this.listFolder = o.listFolder ?? ((dir) => readdir(dir));
  }

  /**
   * The settings, with the notice if the file was damaged OR is simply gone. A file that was damaged and set aside (`.bad`) and not
   * replaced since is still LOST at the next start (the main file is absent, and the defaults would look like the owner's choice),
   * and so is one that vanished (a virus scanner's quarantine, a deletion) leaving only a backup, which is the version before the
   * owner's last save. Either way the settings are not the owner's current choice, so the notice says so until they save settings:
   * `restored-from-backup` when a backup is there to be used, `started-empty` when only a damaged file is.
   */
  get(): Promise<SettingsSnapshot> {
    // Decided in the read's own turn: what the file says and what is beside it are looked at as of the same moment (a listing that
    // fails for any reason but "no such folder" fails the read: the settings are then not applied, and the clean-up waits).
    return this.read(async () => {
      const snap = this.snapshot();
      if (snap.notice) return snap;
      const lost = await this.lostEarlier();
      return lost ? { ...snap, notice: lost } : snap;
    });
  }

  private async lostEarlier(): Promise<StoreNotice | undefined> {
    const files = await this.listFolder(this.folder).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [] as string[];
      throw new SettingsError('the saved settings could not be read');
    });
    if (files.includes(this.name)) return undefined;
    if (files.includes(`${this.name}.bak`) || files.includes(`${this.name}.bak2`)) return 'restored-from-backup';
    if (files.some((f) => f.startsWith(`${this.name}.bad`))) return 'started-empty';
    return undefined; // a first start: nothing was ever there
  }

  private snapshot(): SettingsSnapshot {
    return { settings: copySettings(this.data.settings), ...(this.notice ? { notice: this.notice } : {}) };
  }

  /** Keeps new settings (all of them: a set is checked whole, as the validator does). The backups are refreshed: a setting is worth getting back. */
  async save(settings: AppSettings): Promise<SettingsSnapshot> {
    // Asked for before anything is awaited, so the change is on the queue the moment `save` is called: a read or `flush` asked for
    // after it waits for it.
    let written = false;
    const saved = this.change(
      () => {
        const checked = parseSettings(settings);
        if (!checked) throw new SettingsError('those settings are not usable');
        this.data.settings = checked;
        this.backupDue = true;
      },
      () => {
        written = true;
        this.notice = undefined; // the owner has chosen settings: a damaged file or a lost one is no longer the news
        return this.snapshot();
      },
    );
    // A save that leaves no `.bak` (the first one into a folder with neither a main file nor a `.bak`: there was nothing to rotate) gets
    // one, this very version, so a file that then vanishes is found to have been there and its settings are held, not mistaken for a
    // first start. Decided in the copy's own turn, after this save's write, and only if it was written (a save that failed copies
    // nothing: the main file may be one it could not set aside); asked for in the same turn as the change, so it is next on the queue:
    // a later save cannot come between, and the copy is of this very version.
    const copied = this.copyMainToBackup({ onlyWhenNoBackup: true, when: () => written });
    const snapshot = await saved;
    await copied; // it never throws, and logs a fixed phrase itself when it could not copy: the settings are saved either way
    return snapshot;
  }
}
