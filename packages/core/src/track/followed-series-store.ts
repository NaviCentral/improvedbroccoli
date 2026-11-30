/**
 * The followed series: the series whose events the snapshot service (a later part of improvedbroccoli) takes snapshots of, in
 * `followed-series.json` in the data folder. Each entry records WHEN the series was followed, because that time tells a horizon
 * improvedbroccoli missed while it was closed from one that passed before anyone followed the series. Unfollowing removes the
 * entry and nothing else: every snapshot already taken is kept.
 *
 * The safety of the file is `JsonFileStore`'s, the same as the watchlists'. What is here is the shape of the data, the limit and
 * the changes. Errors the UI may be told about are `FollowedSeriesError`s, whose messages are fixed phrases.
 */
import { isTicker, type FollowedSeries } from '@improvedbroccoli/protocol';
import { JsonFileStore, type StoreNotice } from '../json-file-store';

/** The most series that can be followed: each one costs a list read every 15 minutes, so the cap keeps the snapshot reads small. */
export const MAX_FOLLOWED_SERIES = 200;
const FILE_VERSION = 1;
/** Unix seconds, 2100-01-01: a followed time past it can only be damage. */
const MAX_TS = 4_102_444_800;

export type { FollowedSeries };

export class FollowedSeriesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FollowedSeriesError';
  }
}

interface FileShape {
  version: number;
  series: FollowedSeries[];
}

export interface FollowedSnapshot {
  /** Oldest followed first. */
  series: FollowedSeries[];
  notice?: StoreNotice;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_TS;

/**
 * The data in a file's text; undefined if it is not a followed-series file. Strict: one entry that is not usable makes the whole
 * file damage (it is then set aside and the backups tried), rather than dropping the entry. A series dropped silently would stop
 * being snapshotted, and its snapshots can't be taken again, so the owner is told instead (through the notice, which the page
 * shows once it exists).
 */
function parseFile(text: string): FileShape | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(raw) || raw.version !== FILE_VERSION || !Array.isArray(raw.series) || raw.series.length > MAX_FOLLOWED_SERIES) return undefined;
  const series: FollowedSeries[] = [];
  for (const s of raw.series) {
    if (!isObject(s) || !isTicker(s.seriesTicker) || !isTime(s.followedAt)) return undefined;
    if (series.some((x) => x.seriesTicker === s.seriesTicker)) return undefined;
    series.push({ seriesTicker: s.seriesTicker, followedAt: s.followedAt });
  }
  return { version: FILE_VERSION, series };
}

export interface FollowedSeriesStoreOptions {
  dir: string;
  log?: (line: string) => void;
  file?: string;
  readRetryMs?: number;
  renameFile?: (from: string, to: string) => Promise<void>;
}

export class FollowedSeriesStore extends JsonFileStore<FileShape> {
  private readonly listeners = new Set<(series: FollowedSeries[]) => void>();

  constructor(o: FollowedSeriesStoreOptions) {
    super({
      dir: o.dir,
      file: o.file ?? 'followed-series.json',
      empty: () => ({ version: FILE_VERSION, series: [] }),
      parse: parseFile,
      // The list is replaced when it changes, never edited in place, but the entries are copied too so an undo can't share them.
      copy: (d) => ({ version: d.version, series: d.series.map((s) => ({ ...s })) }),
      fail: (message) => new FollowedSeriesError(message),
      unreadableMessage: 'the saved followed series could not be read',
      logPrefix: 'followed series',
      // Like the settings: a deleted main file with a backup beside it is told to the owner, not read as "followed nothing".
      noticeWhenMainIsMissing: true,
      log: o.log,
      readRetryMs: o.readRetryMs,
      renameFile: o.renameFile,
    });
  }

  get(): Promise<FollowedSnapshot> {
    return this.read(() => this.snapshot());
  }

  /**
   * Follows or unfollows a series, `nowSec` being the time to record for a new follow. Following one already followed keeps its
   * first time (re-following must not move the "after the series was followed" line); unfollowing one that isn't followed
   * changes nothing. Neither tells the listeners; both still rewrite the file with the same content, because `JsonFileStore.change`
   * always writes (the data is unchanged, so nothing is lost). Following beyond `MAX_FOLLOWED_SERIES` is refused, and a real
   * follow or unfollow refreshes the backups: either is worth being able to undo by hand, and a file that was only ever followed
   * into would otherwise have no backup to restore from if the main file were deleted.
   */
  set(seriesTicker: string, follow: boolean, nowSec: number): Promise<FollowedSnapshot> {
    let changed = false;
    return this.change(
      () => {
        if (!isTicker(seriesTicker)) throw new FollowedSeriesError('that is not a series');
        const at = this.data.series.findIndex((s) => s.seriesTicker === seriesTicker);
        if (follow) {
          if (at >= 0) return;
          if (!isTime(nowSec)) throw new FollowedSeriesError('that is not a usable time');
          if (this.data.series.length >= MAX_FOLLOWED_SERIES) throw new FollowedSeriesError(`at most ${MAX_FOLLOWED_SERIES} series can be followed`);
          this.data.series = [...this.data.series, { seriesTicker, followedAt: nowSec }];
          this.backupDue = true;
        } else {
          if (at < 0) return;
          this.data.series = this.data.series.filter((s) => s.seriesTicker !== seriesTicker);
          this.backupDue = true;
        }
        changed = true;
      },
      () => {
        const snap = this.snapshot();
        // Told once the change is written (a change that failed is undone and never gets here), and a listener's own failure
        // is not the change's: the follow is saved either way.
        if (changed) {
          for (const cb of [...this.listeners]) {
            try {
              cb(snap.series.map((s) => ({ ...s })));
            } catch {
              this.base.log?.('followed series: a listener failed');
            }
          }
        }
        return snap;
      },
    );
  }

  /** Hears of every change that was written (not of the first read). Returns the way to stop listening. */
  onChange(cb: (series: FollowedSeries[]) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /** Oldest first: by the time followed, and by ticker for the same second, so the order doesn't depend on a hand-edited file's. */
  private snapshot(): FollowedSnapshot {
    const series = this.data.series
      .map((s) => ({ ...s }))
      .sort((a, b) => a.followedAt - b.followedAt || (a.seriesTicker < b.seriesTicker ? -1 : a.seriesTicker > b.seriesTicker ? 1 : 0));
    return { series, ...(this.notice ? { notice: this.notice } : {}) };
  }
}
