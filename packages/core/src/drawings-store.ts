/**
 * Each instrument's drawings (decision 57, 177a; docs/plan.md, "The parity phase, in detail", slice 1), by its ticker (a perp's, or an
 * event market's), in `drawings.json` in the environment's folder. The safety of the file is `JsonFileStore`'s (the same as the
 * workspace's and the settings'); what is here is the shape and the checks: each instrument's list is the protocol's `parseDrawings` (at
 * most MAX_DRAWINGS, each id once, each kind with its own anchors), at most MAX_DRAWN_INSTRUMENTS instruments, each once and each with a
 * drawing (an instrument whose last drawing goes is dropped). In the file each instrument is an entry of a list, so a ticker is never an
 * object's key. A file that is there but not usable is damage, as in the other stores: it is kept as `.bad` and the backups are tried;
 * a file that is gone is read from the backups too. Either way the page is told (`notice`, with every instrument's drawings) that the
 * drawings came from a backup or start empty, until a save puts a file back: a backup may be up to an hour old. The page saves an
 * instrument's list after each change, so the backups are refreshed at most once an hour (and at the first save of a run), the
 * version before being the one kept, as the workspace's are; a save that leaves no `.bak` (the first into an empty folder) gets one,
 * this very version, so a main file that then vanishes leaves one to read.
 * Errors the page may be told about are `DrawingsError`s, whose messages are fixed phrases.
 */
import { isTicker, parseDrawings, type Drawing } from '@improvedbroccoli/protocol';
import { JsonFileStore, type StoreNotice } from './json-file-store';

const FILE_VERSION = 1;
/** A save refreshes the backups at most this often. */
const BACKUP_EVERY_MS = 60 * 60 * 1000;
/** The most instruments with drawings: with MAX_DRAWINGS each, a bound on the file's size. */
export const MAX_DRAWN_INSTRUMENTS = 200;

export class DrawingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DrawingsError';
  }
}

interface FileShape {
  version: number;
  /** Each instrument with drawings, in the order its first was saved. */
  instruments: { ticker: string; drawings: Drawing[] }[];
}

const copyDrawings = (list: readonly Drawing[]): Drawing[] => list.map((d) => ({ ...d, points: d.points.map((p) => ({ ...p })) }));

function parseFile(text: string): FileShape | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.version !== FILE_VERSION || !Array.isArray(r.instruments) || r.instruments.length > MAX_DRAWN_INSTRUMENTS) return undefined;
  const instruments: FileShape['instruments'] = [];
  const seen = new Set<string>();
  for (const entry of r.instruments) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
    const { ticker, drawings } = entry as Record<string, unknown>;
    if (!isTicker(ticker) || seen.has(ticker)) return undefined;
    const list = parseDrawings(drawings);
    if (!list || list.length === 0) return undefined;
    seen.add(ticker);
    instruments.push({ ticker, drawings: list });
  }
  return { version: FILE_VERSION, instruments };
}

/** An instrument's drawings, and the store's notice when its file was damaged or gone. */
export interface DrawingsSnapshot {
  drawings: Drawing[];
  notice?: StoreNotice;
}

export interface DrawingsStoreOptions {
  dir: string;
  log?: (line: string) => void;
  file?: string;
  readRetryMs?: number;
  renameFile?: (from: string, to: string) => Promise<void>;
  /** The time in ms (tests set it). */
  now?: () => number;
}

export class DrawingsStore extends JsonFileStore<FileShape> {
  private lastBackup = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;

  constructor(o: DrawingsStoreOptions) {
    super({
      dir: o.dir,
      file: o.file ?? 'drawings.json',
      empty: () => ({ version: FILE_VERSION, instruments: [] }),
      parse: parseFile,
      copy: (d) => ({ version: d.version, instruments: d.instruments.map((i) => ({ ticker: i.ticker, drawings: copyDrawings(i.drawings) })) }),
      fail: (message) => new DrawingsError(message),
      unreadableMessage: 'the saved drawings could not be read',
      logPrefix: 'drawings',
      log: o.log,
      readRetryMs: o.readRetryMs,
      renameFile: o.renameFile,
      noticeWhenMainIsMissing: true,
    });
    this.now = o.now ?? Date.now;
  }

  /** The instrument's drawings, in the order drawn, as copies of the store's own (none when it has none), with the store's notice. */
  get(ticker: string): Promise<DrawingsSnapshot> {
    return this.read(() => ({ drawings: copyDrawings(this.data.instruments.find((i) => i.ticker === ticker)?.drawings ?? []), ...(this.notice ? { notice: this.notice } : {}) }));
  }

  /**
   * Keeps the instrument's list whole, checked as the validator does (anything unusable is refused and the file is not changed): an empty
   * list drops the instrument, and an instrument without drawings gets a place only while fewer than MAX_DRAWN_INSTRUMENTS have one.
   */
  async save(ticker: string, drawings: readonly Drawing[]): Promise<void> {
    let refreshed = false;
    let written = false;
    const saved = this.change(
      () => {
        const checked = parseDrawings(drawings);
        if (!isTicker(ticker) || !checked) throw new DrawingsError('those drawings are not usable');
        const list = this.data.instruments;
        const at = list.findIndex((i) => i.ticker === ticker);
        if (checked.length === 0) {
          if (at >= 0) list.splice(at, 1);
        } else if (at >= 0) {
          list[at] = { ticker, drawings: checked };
        } else {
          if (list.length >= MAX_DRAWN_INSTRUMENTS) throw new DrawingsError('too many instruments have drawings');
          list.push({ ticker, drawings: checked });
        }
        if (this.now() - this.lastBackup >= BACKUP_EVERY_MS) {
          this.backupDue = true;
          refreshed = true;
        }
      },
      () => {
        written = true;
        if (refreshed) this.lastBackup = this.now(); // counted once the change was written
        this.notice = undefined; // the owner's own drawings are on file now: a restore or an empty start is no longer the news
      },
    );
    // Asked for in the same turn as the change (next on the queue), and only if it was written; never throws (it logs a fixed phrase itself).
    const copied = this.copyMainToBackup({ onlyWhenNoBackup: true, when: () => written });
    await saved;
    await copied;
  }
}
