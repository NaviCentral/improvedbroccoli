/**
 * The watchlists: several named lists of markets, each row with a "Record" flag, in `watchlists.json` in the data folder.
 * The safety of the file is `JsonFileStore`'s (the same as the settings'); what is here is the shape of the data, the limits and the
 * changes. The markets that are recorded because of a flag (in any list) are the union of the flags, at most `MAX_RECORDED`.
 *
 * Errors the UI may be told about are `WatchlistError`s, whose messages are fixed phrases.
 */
import { isTicker, MAX_NAME_LENGTH, type Watchlist, type WatchlistItem } from '@improvedbroccoli/protocol';
import { JsonFileStore, type StoreNotice } from './json-file-store';

export const MAX_WATCHLISTS = 20;
export const MAX_ITEMS_PER_LIST = 200;
/** The most markets that are recorded because of a flag: until the cost of recording a market is known. */
export const MAX_RECORDED = 25;
/** Adding, removing or flagging a market refreshes the backups at most this often (a rename or delete always does). */
const ITEM_BACKUP_EVERY_MS = 60 * 60 * 1000;
const FILE_VERSION = 1;
export const DEFAULT_LIST_NAME = 'Watchlist';

export type { Watchlist, WatchlistItem };

export class WatchlistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WatchlistError';
  }
}

interface FileShape {
  version: number;
  lists: Watchlist[];
}

export interface WatchlistSnapshot {
  lists: Watchlist[];
  /** The markets recorded because of a flag, in the order of the lists. */
  recorded: string[];
  notice?: StoreNotice;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A list name: 1 to 60 printable characters, no padding, the rule of the protocol's `isName`. */
export function isListName(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.length >= 1 &&
    v.length <= MAX_NAME_LENGTH &&
    v === v.trim() &&
    [...v].every((ch) => {
      const code = ch.codePointAt(0)!;
      return code >= 32 && code !== 127;
    })
  );
}

/** The data in a file's text; undefined if it is not a watchlists file, or has an item that is not usable (not a market, repeated, a wrong type). */
function parseFile(text: string): FileShape | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(raw) || raw.version !== FILE_VERSION || !Array.isArray(raw.lists)) return undefined;
  const lists: Watchlist[] = [];
  for (const l of raw.lists) {
    if (!isObject(l) || !isListName(l.name) || !Array.isArray(l.items) || lists.some((x) => x.name === l.name)) return undefined;
    const items: WatchlistItem[] = [];
    for (const it of l.items) {
      // An item that is not usable makes the file damage (set aside, the backups tried, the owner told): dropping it quietly could stop
      // a market being recorded with no notice, and the next save would make the loss permanent.
      if (!isObject(it) || !isTicker(it.ticker) || items.some((x) => x.ticker === it.ticker)) return undefined;
      items.push({ ticker: it.ticker, record: it.record === true });
    }
    lists.push(l.hidden === true ? { name: l.name, items, hidden: true } : { name: l.name, items });
  }
  return { version: FILE_VERSION, lists };
}

/** A copy of a list (`hidden` is there only when it is set). */
const copyList = (l: Watchlist): Watchlist => ({ name: l.name, items: l.items.map((i) => ({ ...i })), ...(l.hidden === true ? { hidden: true as const } : {}) });

export interface WatchlistStoreOptions {
  dir: string;
  log?: (line: string) => void;
  file?: string;
  readRetryMs?: number;
  renameFile?: (from: string, to: string) => Promise<void>;
  /** The time in ms (tests set it). */
  now?: () => number;
}

export class WatchlistStore extends JsonFileStore<FileShape> {
  private lastItemBackup = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;

  constructor(o: WatchlistStoreOptions) {
    super({
      dir: o.dir,
      file: o.file ?? 'watchlists.json',
      // A first start has one empty list, so there is somewhere to put a market.
      empty: () => ({ version: FILE_VERSION, lists: [{ name: DEFAULT_LIST_NAME, items: [] }] }),
      parse: parseFile,
      // Lists are replaced, never changed in place (an item list is copied when it changes).
      copy: (d) => ({ version: d.version, lists: d.lists.map(copyList) }),
      fail: (message) => new WatchlistError(message),
      unreadableMessage: 'the saved watchlists could not be read',
      logPrefix: 'watchlists',
      log: o.log,
      readRetryMs: o.readRetryMs,
      renameFile: o.renameFile,
      // A file that vanished leaves only a backup, which can be up to an hour behind for item changes: the owner is told.
      noticeWhenMainIsMissing: true,
    });
    this.now = o.now ?? Date.now;
  }

  get(): Promise<WatchlistSnapshot> {
    return this.read(() => this.snapshot());
  }

  /**
   * A change to the markets of a list. The first one after the backups were last refreshed (an hour, or this start) asks for them to
   * be: the file as it was is then kept, so a market removed by mistake can be got back by hand. The time is only counted once the
   * change was written, and a change that changed nothing (`apply` returns false) neither asks for the refresh nor uses it up.
   */
  private itemChange(apply: () => boolean | void): Promise<WatchlistSnapshot> {
    let refreshed = false;
    return this.change(
      () => {
        if (apply() === false) return;
        if (this.now() - this.lastItemBackup >= ITEM_BACKUP_EVERY_MS) {
          this.backupDue = true;
          refreshed = true;
        }
      },
      () => {
        if (refreshed) this.lastItemBackup = this.now();
        return this.saved();
      },
    );
  }

  /** The snapshot after a change that was written: the main file is the owner's now, so a notice of a restore or an empty start is over (as in the settings). */
  private saved(): WatchlistSnapshot {
    this.notice = undefined;
    return this.snapshot();
  }

  private snapshot(): WatchlistSnapshot {
    return {
      lists: this.data.lists.map(copyList),
      recorded: this.recordedNow(),
      ...(this.notice ? { notice: this.notice } : {}),
    };
  }

  /** The distinct markets flagged in any list, in list order, at most `MAX_RECORDED` (a hand-edited file cannot exceed it). */
  private recordedNow(): string[] {
    const seen = new Set<string>();
    for (const l of this.data.lists) for (const i of l.items) if (i.record) seen.add(i.ticker);
    return [...seen].slice(0, MAX_RECORDED);
  }

  private list(name: string): Watchlist {
    const l = this.data.lists.find((x) => x.name === name);
    if (!l) throw new WatchlistError('no such list');
    return l;
  }

  create(name: string): Promise<WatchlistSnapshot> {
    return this.change(
      () => {
        if (!isListName(name)) throw new WatchlistError('that is not a usable list name');
        if (this.data.lists.some((l) => l.name === name)) throw new WatchlistError('a list with that name exists');
        if (this.data.lists.length >= MAX_WATCHLISTS) throw new WatchlistError('too many lists');
        this.data.lists.push({ name, items: [] });
      },
      () => this.saved(),
    );
  }

  rename(name: string, newName: string): Promise<WatchlistSnapshot> {
    return this.change(
      () => {
        const l = this.list(name);
        if (!isListName(newName)) throw new WatchlistError('that is not a usable list name');
        if (name !== newName && this.data.lists.some((x) => x.name === newName)) throw new WatchlistError('a list with that name exists');
        l.name = newName;
        this.backupDue = true;
      },
      () => this.saved(),
    );
  }

  /** Shows or hides a list's chip on the watchlist panels' tab bars (when those panels exist): a display choice, kept with the lists. */
  setVisible(name: string, visible: boolean): Promise<WatchlistSnapshot> {
    return this.change(
      () => {
        const l = this.list(name);
        if (visible) delete l.hidden;
        else l.hidden = true;
      },
      () => this.saved(),
    );
  }

  delete(name: string): Promise<WatchlistSnapshot> {
    return this.change(
      () => {
        this.list(name);
        this.data.lists = this.data.lists.filter((l) => l.name !== name);
        this.backupDue = true;
      },
      () => this.saved(),
    );
  }

  /** Adds a market to the end of a list (nothing happens if it is on it already). */
  add(listName: string, ticker: string): Promise<WatchlistSnapshot> {
    return this.itemChange(
      () => {
        const l = this.list(listName);
        if (!isTicker(ticker)) throw new WatchlistError('that is not a market');
        if (l.items.some((i) => i.ticker === ticker)) return false;
        if (l.items.length >= MAX_ITEMS_PER_LIST) throw new WatchlistError('that list is full');
        l.items.push({ ticker, record: false });
      },
    );
  }

  remove(listName: string, ticker: string): Promise<WatchlistSnapshot> {
    return this.itemChange(
      () => {
        const l = this.list(listName);
        const before = l.items.length;
        l.items = l.items.filter((i) => i.ticker !== ticker);
        if (l.items.length === before) throw new WatchlistError('that market is not on the list');
      },
    );
  }

  /** Sets the Record flag of a market on a list. At most `MAX_RECORDED` distinct markets may be flagged in all. */
  setRecord(listName: string, ticker: string, record: boolean): Promise<WatchlistSnapshot> {
    return this.itemChange(
      () => {
        const item = this.list(listName).items.find((i) => i.ticker === ticker);
        if (!item) throw new WatchlistError('that market is not on the list');
        const changed = item.record !== record;
        item.record = record;
        if (record) {
          const flagged = new Set<string>();
          for (const l of this.data.lists) for (const x of l.items) if (x.record) flagged.add(x.ticker);
          // refused (and undone) rather than silently not recorded
          if (flagged.size > MAX_RECORDED) throw new WatchlistError(`at most ${MAX_RECORDED} markets can be recorded`);
        }
        return changed;
      },
    );
  }
}
