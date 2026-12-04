/**
 * Each instrument's drawings and alerts (decision 57, 177a and 179a; docs/plan.md, "The parity phase, in detail", slice 1), by its ticker
 * (a perp's, or an event market's), in `drawings.json` in the environment's folder. The safety of the file is `JsonFileStore`'s (the same
 * as the workspace's and the settings'); what is here is the shape and the checks: each instrument's drawings are the protocol's
 * `parseDrawings` (at most MAX_DRAWINGS, each id once, each kind with its own anchors) and its alerts its `parseAlerts` against them (at
 * most MAX_ALERTS, each on a drawing there or a price, with a condition it takes), at most MAX_DRAWN_INSTRUMENTS instruments, each once
 * and each with a drawing or an alert (an instrument whose last goes is dropped). An entry from before alerts, with none, has none. In
 * the file each instrument is an entry of a list, so a ticker is never an object's key. A file that is there but not usable is damage,
 * as in the other stores: it is kept as `.bad` and the backups are tried;
 * a file that is gone is read from the backups too. Either way the page is told (`notice`, with every instrument's drawings) that the
 * drawings came from a backup or start empty, until a save puts a file back: a backup may be up to an hour old. The page saves an
 * instrument's list after each change, so the backups are refreshed at most once an hour (and at the first save of a run), the
 * version before being the one kept, as the workspace's are; a save that leaves no `.bak` (the first into an empty folder) gets one,
 * this very version, so a main file that then vanishes leaves one to read.
 * Errors the page may be told about are `DrawingsError`s, whose messages are fixed phrases.
 */
import { isTicker, parseAlerts, parseDrawings, type Drawing, type DrawingAlert } from '@improvedbroccoli/protocol';
import { JsonFileStore, type StoreNotice } from './json-file-store';

const FILE_VERSION = 1;
/** A save refreshes the backups at most this often. */
const BACKUP_EVERY_MS = 60 * 60 * 1000;
/** The most instruments with drawings or alerts: with MAX_DRAWINGS and MAX_ALERTS each, a bound on the file's size. */
export const MAX_DRAWN_INSTRUMENTS = 200;

export class DrawingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DrawingsError';
  }
}

interface FileShape {
  version: number;
  /** Each instrument with drawings or alerts, in the order its first was saved. */
  instruments: { ticker: string; drawings: Drawing[]; alerts: DrawingAlert[] }[];
}

const copyDrawings = (list: readonly Drawing[]): Drawing[] => list.map((d) => ({ ...d, points: d.points.map((p) => ({ ...p })) }));
const copyAlerts = (list: readonly DrawingAlert[]): DrawingAlert[] => list.map((a) => ({ ...a }));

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
    const { ticker, drawings, alerts } = entry as Record<string, unknown>;
    if (!isTicker(ticker) || seen.has(ticker)) return undefined;
    const list = parseDrawings(drawings);
    const set = list ? parseAlerts(alerts === undefined ? [] : alerts, list) : undefined;
    if (!list || !set || list.length + set.length === 0) return undefined;
    seen.add(ticker);
    instruments.push({ ticker, drawings: list, alerts: set });
  }
  return { version: FILE_VERSION, instruments };
}

/** An instrument's drawings and alerts, and the store's notice when its file was damaged or gone. */
export interface DrawingsSnapshot {
  drawings: Drawing[];
  alerts: DrawingAlert[];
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
      copy: (d) => ({ version: d.version, instruments: d.instruments.map((i) => ({ ticker: i.ticker, drawings: copyDrawings(i.drawings), alerts: copyAlerts(i.alerts) })) }),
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

  /** The instrument's drawings, in the order drawn, and its alerts, in the order set, as copies of the store's own (none when it has none), with the store's notice. */
  get(ticker: string): Promise<DrawingsSnapshot> {
    return this.read(() => {
      const held = this.data.instruments.find((i) => i.ticker === ticker);
      return { drawings: copyDrawings(held?.drawings ?? []), alerts: copyAlerts(held?.alerts ?? []), ...(this.notice ? { notice: this.notice } : {}) };
    });
  }

  /**
   * Keeps the instrument's lists whole, checked as the validator does, the alerts against the drawings (anything unusable is refused and
   * the file is not changed): no drawing and no alert drops the instrument, and an instrument without either gets a place only while
   * fewer than MAX_DRAWN_INSTRUMENTS have one.
   */
  async save(ticker: string, drawings: readonly Drawing[], alerts: readonly DrawingAlert[]): Promise<void> {
    let refreshed = false;
    let written = false;
    const saved = this.change(
      () => {
        const checked = parseDrawings(drawings);
        const set = checked ? parseAlerts(alerts, checked) : undefined;
        if (!isTicker(ticker) || !checked || !set) throw new DrawingsError('those drawings are not usable');
        const list = this.data.instruments;
        const at = list.findIndex((i) => i.ticker === ticker);
        if (checked.length + set.length === 0) {
          if (at >= 0) list.splice(at, 1);
        } else if (at >= 0) {
          list[at] = { ticker, drawings: checked, alerts: set };
        } else {
          if (list.length >= MAX_DRAWN_INSTRUMENTS) throw new DrawingsError('too many instruments have drawings');
          list.push({ ticker, drawings: checked, alerts: set });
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
