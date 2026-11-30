/**
 * A JSON file that is kept safe: the safe-file base shared by the settings, watchlists and followed-series stores, so the watchlists
 * have the same guarantees. A store is a class that extends this one and says what its data looks like (`parse`, `empty`, `copy`)
 * and what its changes are; the guarantees are these:
 *  - every write goes to a temporary file that is flushed to disk and then renamed over the old one, so neither a kill nor a power
 *    cut leaves half a file;
 *  - two earlier versions are kept, `.bak` and `.bak2`, rotated when a change asks for it (`backupDue`: a delete, a rename: the kind
 *    of change that is worth being able to undo by hand); auto-saves do not touch them;
 *  - a file that is there but cannot be PARSED (damaged, or from another version) is kept as `.bad` (or `.bad-<time>` if one is
 *    already kept) and the backups are tried. The owner is told (`notice`) when the data came from a backup or the store started
 *    empty; and if nothing was saved since (the main file is still gone and a `.bad` is still there) the NEXT starts tell them again,
 *    until a save puts a main file back: a notice that is given once and then forgotten would hide a loss;
 *  - the backups are only rotated from a `.bak` that reads and parses as the store's data: a `.bak` left half-written by a crash
 *    must not replace a good `.bak2`. A `.bak` that cannot be READ (locked for a moment, after the brief retries) is not "bad": nothing
 *    is rotated and `.bak` is not replaced either, so both generations stay until the next change that asks for a backup;
 *  - a backup copy is made beside its destination (`<name>.tmp`), flushed, and only then renamed into place, so the old backup is
 *    untouched until the new one is whole;
 *  - a file that cannot be READ (locked by a scanner, permissions) is not damage: the read is retried, and if it still fails the store
 *    refuses to start (every call fails) and writes nothing, so a real file is never overwritten because it was busy. A failure is not
 *    remembered: the next call tries again;
 *  - a change that cannot be written is undone in memory. The file steps of a write (the temporary file, the backup copies, the
 *    rename) are tried again, a few times with short pauses, when Windows refuses them for a moment (EPERM, EBUSY, EACCES: a virus
 *    scanner or an indexer holding the new file); any other error is not retried;
 *  - changes run one at a time, in the order asked, and `flush()` waits for every change asked for so far; a read (`read`) waits for
 *    the changes asked for before it, so it never returns a change that is still being written.
 */
import { access, copyFile, mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

const READ_TRIES = 3;
const READ_RETRY_MS = 100;
/**
 * The pauses between the tries of a file step of a write that Windows refused for a moment: five tries in all, at most 370 ms of
 * waiting per step. A write has up to four such steps (the temporary file, the two backup copies, the rename), so one stuck save can
 * wait about 1.5 s in all. A scanner or an indexer holds a new file for a few tens of milliseconds, so the first pauses are short and the later
 * ones longer; waiting much more would hold up every save queued behind this one (the owner's edits save on every change).
 */
const WRITE_RETRY_PAUSES_MS: readonly number[] = [20, 50, 100, 200];
/** The errors that mean "in use for the moment" and not "this will not work" (a full disk, a bad path and so on are not retried). */
const BRIEF_ERROR_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Where the saved data came from, when it was not the main file (the UI says so). */
export type StoreNotice = 'restored-from-backup' | 'started-empty';

export interface JsonFileStoreOptions<D> {
  dir: string;
  /** The file's name. */
  file: string;
  /** The data of a file that does not exist yet. */
  empty: () => D;
  /** The data in `text`, or undefined if it cannot be used (damaged, another version, a wrong field). */
  parse: (text: string) => D | undefined;
  /** A copy that a change can be undone to: what a change touches must be copied (an array it changes, an object it replaces). */
  copy: (data: D) => D;
  /** The error for a message that is meant for the UI (a fixed phrase): the subclass's own error class. */
  fail: (message: string) => Error;
  /** What the UI is told when the file cannot be read, and the prefix of the log lines ("watchlists"). */
  unreadableMessage: string;
  logPrefix: string;
  /** A fixed phrase about something that went wrong (no paths, no contents). */
  log?: (line: string) => void;
  /** Pause between tries of a read that failed (tests make it short). */
  readRetryMs?: number;
  /** Pauses between the tries of a write step that failed for a moment (tests make them short). Default: 20, 50, 100, 200 ms. */
  writeRetryPausesMs?: readonly number[];
  /** The rename that puts a finished file in place (tests make it fail). */
  renameFile?: (from: string, to: string) => Promise<void>;
  /**
   * Say `restored-from-backup` also when the main file is simply GONE (not damaged) and a backup was used: a file that vanished (a
   * scanner's quarantine, a deletion) leaves the version before the last save, which is not the owner's current choice. For stores
   * whose contents decide something that cannot be undone (the settings, whose clean-up deletes recordings; the owner's
   * probabilities and the followed series, which can't be rebuilt).
   */
  noticeWhenMainIsMissing?: boolean;
}

type ReadResult<D> = { kind: 'absent' } | { kind: 'ok'; data: D } | { kind: 'damaged' };

export abstract class JsonFileStore<D> {
  protected data: D;
  protected notice: StoreNotice | undefined;
  /** The next write must rotate the backups (a change that is worth undoing asked for it). */
  protected backupDue = false;
  private loaded: Promise<void> | undefined;
  private queue: Promise<void> = Promise.resolve();
  /** The backups were rotated for the file now in place, and no write has replaced it since: rotating again would lose a generation. */
  private rotatedForMain = false;
  /** The main file was found damaged and set aside; remembered if reading the backups then fails, so a retry still tells the page. */
  private damagedMain = false;
  private readonly main: string;

  constructor(protected readonly base: JsonFileStoreOptions<D>) {
    this.main = path.join(base.dir, base.file);
    this.data = base.empty();
  }

  /** Reads the file once. A failure is not kept: the next call tries again. */
  load(): Promise<void> {
    if (!this.loaded) {
      const attempt = this.readAll();
      this.loaded = attempt;
      attempt.catch(() => {
        if (this.loaded === attempt) this.loaded = undefined;
      });
    }
    return this.loaded;
  }

  /** Reads and parses one file. Only "no such file" means absent; any other failure is retried and then thrown. */
  private async tryRead(file: string): Promise<ReadResult<D>> {
    for (let i = 0; i < READ_TRIES; i++) {
      try {
        const text = await readFile(file, 'utf8');
        const data = this.base.parse(text);
        return data !== undefined ? { kind: 'ok', data } : { kind: 'damaged' };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
        if (i < READ_TRIES - 1) await new Promise((r) => setTimeout(r, this.base.readRetryMs ?? READ_RETRY_MS));
      }
    }
    this.base.log?.(`${this.base.logPrefix}: the saved file could not be read (it may be in use); nothing was changed`);
    throw this.base.fail(this.base.unreadableMessage);
  }

  private async readAll(): Promise<void> {
    const prefix = this.base.logPrefix;
    await mkdir(this.base.dir, { recursive: true });
    const first = await this.tryRead(this.main);
    if (first.kind === 'ok') {
      this.data = first.data;
      return;
    }
    if (first.kind === 'damaged') {
      this.base.log?.(`${prefix}: the saved file could not be understood; trying the backups`);
      // Kept for the owner, never silently overwritten: if it cannot be moved aside, nothing may be written over it.
      try {
        await (this.base.renameFile ?? rename)(this.main, await this.freeBadName());
      } catch {
        this.base.log?.(`${prefix}: the damaged file could not be set aside; nothing was changed`);
        throw this.base.fail(this.base.unreadableMessage);
      }
      this.damagedMain = true;
    }
    const damaged = this.damagedMain;
    const gone = first.kind === 'absent' && this.base.noticeWhenMainIsMissing === true;
    // A damage of an EARLIER start: the main file was set aside as `.bad` and no save has put a main file back since (a save creates
    // it, and then this is not reached), so the owner has not got their data back and is told again, whichever backup is used. Not
    // compared by time: copies and renames do not keep file times in an order that says which is newer.
    const earlier = !damaged && first.kind === 'absent' && (await this.hasBadFile());
    const lost = damaged || earlier;
    for (const suffix of ['.bak', '.bak2']) {
      const next = await this.tryRead(`${this.main}${suffix}`);
      if (next.kind === 'ok') {
        this.data = next.data;
        if (lost || gone) {
          this.base.log?.(`${prefix}: ${gone ? 'the file is gone; ' : ''}restored from the ${suffix === '.bak' ? 'backup' : 'older backup'}`);
          this.notice = 'restored-from-backup';
        }
        return;
      }
      if (next.kind === 'damaged') this.base.log?.(`${prefix}: a backup could not be understood either`);
    }
    if (lost) {
      this.base.log?.(`${prefix}: no backup could be used; starting empty`);
      this.notice = 'started-empty';
    }
  }

  /** True when a damaged file set aside by an earlier start (`.bad`, `.bad-<time>`) is still in the folder. A listing is retried like a read; one that still fails fails the read. */
  private async hasBadFile(): Promise<boolean> {
    const bad = `${this.base.file}.bad`;
    for (let i = 0; i < READ_TRIES; i++) {
      try {
        const files = await readdir(this.base.dir);
        return files.some((f) => f === bad || f.startsWith(`${bad}-`));
      } catch {
        if (i < READ_TRIES - 1) await new Promise((r) => setTimeout(r, this.base.readRetryMs ?? READ_RETRY_MS));
      }
    }
    this.base.log?.(`${this.base.logPrefix}: the folder could not be listed; nothing was changed`);
    throw this.base.fail(this.base.unreadableMessage);
  }

  /** `.bad`, or `.bad-<time>` if an earlier damaged file is already kept under that name (never overwritten). */
  private async freeBadName(): Promise<string> {
    const plain = `${this.main}.bad`;
    const taken = await access(plain).then(() => true, () => false);
    return taken ? `${plain}-${Date.now()}` : plain;
  }

  /** Resolves when every change asked for so far has finished (or failed). */
  async flush(): Promise<void> {
    await this.queue.catch(() => undefined);
  }

  /**
   * Reads the data in its turn: after every change asked for before it has finished (or failed and been undone), so a reader never
   * sees a change that is still being written and may yet be undone. Does not hold up later changes.
   */
  protected read<T>(result: () => T | Promise<T>): Promise<T> {
    return this.queue.then(async () => {
      await this.load();
      return (await result()) as T;
    });
  }

  /**
   * Runs one change in its turn: waits for the first read, applies it, writes the file, and undoes it in memory if the write failed.
   * Registered on the queue the moment it is asked for, so `flush` waits for it even before its turn. Resolves with what `result`
   * returns as of the end of ITS turn (a later change that fails and is undone is never in it).
   */
  protected change<T>(apply: () => void, result: () => T): Promise<T> {
    const run = this.queue
      .catch(() => undefined)
      .then(async (): Promise<T> => {
        await this.load();
        const before = this.base.copy(this.data);
        const backupWasDue = this.backupDue;
        try {
          apply();
          await this.write();
        } catch (err) {
          this.data = before;
          this.backupDue = backupWasDue;
          throw err;
        }
        return result();
      });
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Runs a file step, and again after each pause when it failed with a brief error; any other error, or the last one, is thrown. */
  private async retryBriefly<T>(step: () => Promise<T>): Promise<T> {
    const pauses = this.base.writeRetryPausesMs ?? WRITE_RETRY_PAUSES_MS;
    for (let i = 0; ; i++) {
      try {
        return await step();
      } catch (err) {
        if (i >= pauses.length || !isBrief(err)) throw err;
        await new Promise((r) => setTimeout(r, pauses[i]));
      }
    }
  }

  /**
   * What `.bak` is: 'good' (it parses as the store's data), 'bad' (it is not there, or does not parse), or 'unreadable' (it is there
   * but could not be read, after the same brief retries as a read: a scanner holds it). Only 'bad' is a fact about the file.
   */
  private async bakState(): Promise<'good' | 'bad' | 'unreadable'> {
    for (let i = 0; i < READ_TRIES; i++) {
      try {
        return this.base.parse(await readFile(`${this.main}.bak`, 'utf8')) !== undefined ? 'good' : 'bad';
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'bad';
        if (i < READ_TRIES - 1) await new Promise((r) => setTimeout(r, this.base.readRetryMs ?? READ_RETRY_MS));
      }
    }
    return 'unreadable';
  }

  /**
   * Copies the main file to `.bak`, flushed to disk, with the store's brief retries; true if it was copied, false if not (no main
   * file, `when` saying no, a `.bak` already there when `onlyWhenNoBackup` is set, or the copy failed: it never throws). The old
   * `.bak` is untouched unless the new copy is whole. Waits for the changes asked for before it (so it never copies a file that is
   * being replaced), and asks `when` and looks for `.bak` in its own turn; do not wait for it from inside a change.
   */
  copyMainToBackup(options: { onlyWhenNoBackup?: boolean; when?: () => boolean } = {}): Promise<boolean> {
    const run = this.queue
      .catch(() => undefined)
      .then(async (): Promise<boolean> => {
        try {
          if (options.when && !options.when()) return false;
          if (options.onlyWhenNoBackup && (await this.backupIsThere())) return false;
          return await this.retryBriefly(() => this.copyDurably(this.main, `${this.main}.bak`));
        } catch {
          this.base.log?.(`${this.base.logPrefix}: the backup copy could not be made`);
          return false;
        }
      });
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Whether `.bak` is there; one that cannot be looked at (any error but "no such file") counts as there, so it is never overwritten. */
  private async backupIsThere(): Promise<boolean> {
    return access(`${this.main}.bak`).then(() => true, (err: NodeJS.ErrnoException) => err.code !== 'ENOENT');
  }

  /**
   * Copies a file so that `to` is replaced only by a whole, flushed copy: copy to `<to>.tmp`, flush it, rename it over `to`. A failure
   * at any step removes the temporary file and leaves `to` as it was. A missing source is not an error (nothing to keep yet): false.
   */
  private async copyDurably(from: string, to: string): Promise<boolean> {
    const tmp = `${to}.tmp`;
    try {
      try {
        await copyFile(from, tmp);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      }
      const handle = await open(tmp, 'r+');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, to);
      return true;
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined); // the step's own error is the one that matters
      throw err;
    }
  }

  private async write(): Promise<void> {
    const text = JSON.stringify(this.data);
    const tmp = `${this.main}.tmp`;
    await mkdir(this.base.dir, { recursive: true });
    // Each file step is tried again when the error is a brief one (see `retryBriefly`). The temporary file is included: right after a
    // failed rename removed the old one, Windows can refuse to create it again for a moment while the removal finishes. Opening with
    // 'w' empties the file, so a second try starts from nothing and cannot leave half of the first one's text.
    await this.retryBriefly(async () => {
      // Flushed to disk before it replaces the old file: a power cut then cannot leave an empty file in its place.
      const handle = await open(tmp, 'w');
      try {
        await handle.writeFile(text, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
    });
    if (this.backupDue && !this.rotatedForMain) {
      // The version being replaced becomes `.bak`, and the one before it `.bak2` (nothing to move the first times). Each copy is
      // tried again alone, so a brief failure of the second does not copy the first again; if the second gives up, `rotatedForMain`
      // is still false and the next try repeats the first copy, which gives the same `.bak2` because `.bak` has not changed yet.
      // Each copy goes to a temporary file and is renamed into place once flushed, so a failure of a copy leaves the old backup as it
      // was. `.bak` goes over `.bak2` only if it reads and parses as the store's data: a `.bak` a crash left half-copied would
      // otherwise destroy the good `.bak2`. When it is not there or does not parse, `.bak2` is left as it is (and `.bak` is replaced
      // just below). When it cannot be read at all (after the brief retries), nothing is rotated and `.bak` is kept too: both
      // generations stay, and the next change that asks for a backup tries again.
      // KNOWN LIMIT: the rotation mark (`rotatedForMain`) lives only in memory, so a crash between the rotation and the rename
      // loses one backup generation: the next start rotates again, and `.bak2` then gets what the first rotation put in `.bak`.
      const bak = await this.bakState();
      if (bak === 'unreadable') {
        this.base.log?.(`${this.base.logPrefix}: the backup could not be read (it may be in use); the backups were not rotated this time`);
      } else {
        if (bak === 'good') await this.retryBriefly(() => this.copyDurably(`${this.main}.bak`, `${this.main}.bak2`));
        await this.retryBriefly(() => this.copyDurably(this.main, `${this.main}.bak`));
        this.rotatedForMain = true; // if the rename below fails and this is tried again, the same version must not be rotated twice
      }
    }
    // The main file is only replaced by the rename, which is atomic: a try that failed has changed nothing, so trying it again is safe.
    await this.retryBriefly(() => (this.base.renameFile ?? rename)(tmp, this.main)).catch(async (err: unknown) => {
      // The rename's error is the one that says what went wrong: a cleanup that fails too (the same scanner may still hold the
      // temporary file) must not replace it. The next write's own open truncates whatever is left.
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    });
    this.rotatedForMain = false; // a new file is in place
    this.backupDue = false;
  }
}

function isBrief(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && BRIEF_ERROR_CODES.has(code);
}
