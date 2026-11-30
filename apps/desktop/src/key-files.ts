/**
 * The key files in one folder (docs/desktop.md, "Keys"). Node's file system only, so it is tested without Electron.
 *
 * A write of several files is one transaction, so a failure (a lock held by an antivirus scan or an indexer, a full disk)
 * or a crash part-way never leaves a mixture of old and new files:
 *   0. every `.bak` in the folder is removed (a backup of an earlier write whose clean-up failed must never be mistaken
 *      for this write's);
 *   1. every new file is written under a temporary name and flushed to disk;
 *   2. a journal file (`keys.txn`) records which files are about to be replaced;
 *   3. each old file is renamed to `<name>.bak`, and its new file renamed into place;
 *   4. the journal is deleted (this is the commit), then the backups.
 * If anything fails before step 4, the backups are put back and the new files removed. If a crash leaves a journal behind,
 * the same rollback runs at the next start, before any operation: the old files win.
 *
 * A journal that does not parse (or has the wrong shape) is taken to have been cut off while it was being written. That
 * happens before anything is replaced, because the journal is flushed before the first rename and no backup can exist
 * before it is complete (every one is removed first). If an unparseable journal is nevertheless found next to backups,
 * that assumption is wrong (the file was damaged afterwards), and the backups are put back over their files, which restores
 * the old state either way. A journal whose name has a path separator, `..` or is empty is malformed too. A journal that is
 * listed but gone when it is read (`ENOENT`) means the write was committed (deleting the journal IS the commit): it is no
 * journal, only the sweep runs, and no backup is ever put back. A journal that cannot be READ for another reason (a lock, an
 * I/O error) says nothing about its content and is never discarded: the call fails and is tried again. If the rollback itself fails, the error is `FilesInconsistentError`
 * and the journal stays, so the next call tries again. Leftover `.tmp` and `.bak` files are swept after the recovery on a
 * best-effort basis: they are harmless to reads, so one that cannot be deleted does not make any call fail.
 *
 * Every operation (read, write, conditional write, remove) first makes sure the recovery has run, then runs one at a time,
 * in order: a read never sees the middle of a write, and two writes never share the journal or the temporary names.
 *
 * On Windows a virus scanner or an indexer opens a freshly written file for a moment, and Node does not retry: the system's
 * own rename, remove and write are therefore tried up to 5 times, 100 ms apart, on EBUSY, EPERM and EACCES, and then the last
 * error is thrown. Operations that tests inject are not retried.
 */
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { FilesInconsistentError, type KeyFiles } from '@improvedbroccoli/kalshi-keys';

/** The operations tests replace, to make one fail at a chosen moment. */
export interface KeyFileOps {
  rename(from: string, to: string): Promise<void>;
  /** Writes a file and flushes it to disk. */
  write(file: string, data: Uint8Array): Promise<void>;
  rm(file: string, opts?: { force?: boolean }): Promise<void>;
  /** Reads the journal as text. */
  readText(file: string): Promise<string>;
  /** Looks a file up: resolves if it is there, rejects with the error's `code` (`ENOENT` when it is not). */
  stat(file: string): Promise<unknown>;
}

/** The retries around the system's own operations (tests replace the pause and the operations underneath). */
export interface KeyFileSystemOptions {
  sleep?: (ms: number) => Promise<void>;
  system?: Partial<Pick<KeyFileOps, 'rename' | 'write' | 'rm'>>;
}

const JOURNAL = 'keys.txn';
export const RETRY_TRIES = 5;
export const RETRY_PAUSE_MS = 100;
const RETRY_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'EACCES']);

async function writeSynced(file: string, data: Uint8Array): Promise<void> {
  const handle = await open(file, 'w', 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync(); // on disk before any rename makes it the real file
  } finally {
    await handle.close();
  }
}

/** The operation, tried again while it fails with a lock-like error: `RETRY_TRIES` tries in all, then the last error is thrown. */
function retrying<A extends unknown[], R>(op: (...args: A) => Promise<R>, sleep: (ms: number) => Promise<void>): (...args: A) => Promise<R> {
  return async (...args: A) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await op(...args);
      } catch (err) {
        if (attempt >= RETRY_TRIES || !RETRY_CODES.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
        await sleep(RETRY_PAUSE_MS);
      }
    }
  };
}

/** A journal of the right shape: a list of names and a list of those that existed before, both of file names (no folder part). */
function parseJournal(text: string): { names: string[]; hadOld: string[] } | null {
  try {
    const parsed = JSON.parse(text) as { names?: unknown; hadOld?: unknown } | null;
    // A name is joined to the key folder: one that leaves it (a separator, `..`) or names nothing is not one of ours.
    const fileName = (x: unknown): boolean => typeof x === 'string' && x !== '' && !/[/\\]/.test(x) && !x.includes('..');
    const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(fileName);
    if (parsed && strings(parsed.names) && strings(parsed.hadOld)) return { names: parsed.names, hadOld: parsed.hadOld };
  } catch {
    // it does not parse
  }
  return null;
}

export function createKeyFiles(dir: string, ops: Partial<KeyFileOps> = {}, options: KeyFileSystemOptions = {}): KeyFiles {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const sys = options.system ?? {};
  const mv = ops.rename ?? retrying(sys.rename ?? rename, sleep);
  const write = ops.write ?? retrying(sys.write ?? writeSynced, sleep);
  const remove = ops.rm ?? retrying(sys.rm ?? ((file: string, opts?: { force?: boolean }) => rm(file, opts)), sleep);
  const readText = ops.readText ?? ((file: string) => readFile(file, 'utf8'));
  const lookUp = ops.stat ?? ((file: string) => stat(file));
  const file = (name: string) => path.join(dir, name);

  /** Only "no such file" is "not there": any other error (a lock, an I/O error) fails the call, never a guess. */
  const exists = (target: string): Promise<boolean> =>
    lookUp(target).then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return false;
        throw err;
      },
    );

  /** Puts the old files back: each `.bak` over its file; a file that did not exist before is removed. */
  async function restore(names: readonly string[], hadOld: ReadonlySet<string>): Promise<void> {
    for (const name of names) {
      if (hadOld.has(name)) {
        // No look-up first (on Windows a file deleted while a scanner holds it can fail its `stat` with EPERM): try the move.
        try {
          await mv(`${file(name)}.bak`, file(name));
        } catch (err) {
          // no backup: the old file was never moved, so it is still in place
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      } else {
        await remove(file(name), { force: true });
      }
    }
  }

  /** Leftovers are harmless to reads, so one that cannot be deleted is left for the next time (nothing is logged: a path is not to be named). */
  async function sweep(): Promise<void> {
    for (const entry of await readdir(dir)) {
      if (entry.endsWith('.tmp') || entry.endsWith('.bak')) await remove(file(entry), { force: true }).catch(() => undefined);
    }
  }

  /** At the first use: finish or undo whatever an earlier run left half-done. */
  async function recoverNow(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    if (entries.includes(JOURNAL)) {
      let text = '';
      let vanished = false;
      try {
        text = await readText(file(JOURNAL));
      } catch (err) {
        // Not being able to READ it (a lock held by a scan, an I/O error) says nothing about what is in it: try again later.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        // Gone: deleting the journal is the commit, so the write was committed. No journal; no backup is put back.
        vanished = true;
      }
      // Unparseable or of the wrong shape: cut off while being written, which happens before anything is replaced.
      const journal = parseJournal(text);
      try {
        if (vanished) {
          // committed: only the sweep below runs
        } else if (journal) {
          // A write that never reached its commit: the old files are the truth.
          await restore(journal.names, new Set(journal.hadOld));
        } else {
          // Damaged, though a cut-off journal cannot have backups next to it: put whatever backups there are back.
          for (const entry of entries.filter((e) => e.endsWith('.bak'))) await mv(file(entry), file(entry.slice(0, -'.bak'.length)));
        }
      } catch {
        throw new FilesInconsistentError();
      }
      await remove(file(JOURNAL), { force: true });
    }
    await sweep();
  }

  let recovered: Promise<void> | undefined;
  /** Runs once; if it fails, it is tried again at the next call. */
  const recover = (): Promise<void> => {
    recovered ??= recoverNow().catch((err: unknown) => {
      recovered = undefined;
      throw err;
    });
    return recovered;
  };

  /** One operation at a time, in the order asked, each after the recovery. A failure of one does not stop the next. */
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const guarded = async () => {
      await recover();
      return run();
    };
    const result = tail.then(guarded, guarded);
    tail = result.catch(() => undefined);
    return result;
  };

  /** The one-file-or-more transaction (steps 0 to 4 above). Runs inside `exclusive`, after the recovery. */
  async function transaction(entries: readonly { name: string; data: Uint8Array }[]): Promise<void> {
    await mkdir(dir, { recursive: true });
    const names = entries.map((e) => e.name);
    const temp = (name: string) => `${file(name)}.tmp`;
    const dropTemps = async () => {
      for (const name of names) await remove(temp(name), { force: true }).catch(() => undefined);
    };

    // 0. No backup of an earlier write may be left to confuse a rollback (its removal can fail, e.g. under a scan): all of them go.
    for (const entry of await readdir(dir)) if (entry.endsWith('.bak')) await remove(file(entry), { force: true }); // a failure here changes nothing yet

    // 1. The new files, under temporary names, on disk.
    try {
      for (const e of entries) await write(temp(e.name), e.data);
    } catch (err) {
      await dropTemps();
      throw err;
    }

    // 2. The journal. Without it a crash could not be undone, so nothing is replaced if it can't be written.
    const hadOld = new Set<string>();
    try {
      for (const name of names) if (await exists(file(name))) hadOld.add(name);
      await write(file(JOURNAL), new TextEncoder().encode(JSON.stringify({ names, hadOld: [...hadOld] })));
    } catch (err) {
      await remove(file(JOURNAL), { force: true }).catch(() => undefined);
      await dropTemps();
      throw err;
    }

    // 3 and 4. Replace, then commit.
    try {
      for (const name of names) {
        if (hadOld.has(name)) await mv(file(name), `${file(name)}.bak`);
        await mv(temp(name), file(name));
      }
      await remove(file(JOURNAL)); // the commit: from here the new files are the truth
    } catch (err) {
      try {
        await restore(names, hadOld);
        await remove(file(JOURNAL), { force: true });
      } catch {
        recovered = undefined; // the journal stays, so the next call must run the recovery again
        throw new FilesInconsistentError();
      }
      await dropTemps();
      throw err;
    }
    for (const name of names) await remove(`${file(name)}.bak`, { force: true }).catch(() => undefined);
  }

  const readCurrent = async (name: string): Promise<Uint8Array | null> => {
    try {
      return new Uint8Array(await readFile(file(name)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  };

  return {
    read: (name) => exclusive(() => readCurrent(name)),

    writeAll: (entries) => exclusive(() => transaction(entries)),

    writeIfUnchanged: (name, expected, data) =>
      exclusive(async () => {
        const current = await readCurrent(name);
        if (current === null || !Buffer.from(current).equals(expected)) return false;
        await transaction([{ name, data }]);
        return true;
      }),

    remove: (name) =>
      exclusive(async () => {
        // A leftover of an earlier write must not outlive the key it belonged to: no encrypted copy of an old key stays behind.
        // They go first and the file last, so a failure part-way leaves the key file in place and the removal can be tried again.
        await remove(`${file(name)}.bak`, { force: true });
        await remove(`${file(name)}.tmp`, { force: true });
        await remove(file(name), { force: true });
      }),
  };
}
