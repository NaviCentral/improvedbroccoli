/**
 * Main's real file operations for the latch store (latch.ts), with the flush the store needs (docs/stopping.md, "The latch file").
 *
 * Why every write is flushed: writing a file only hands the bytes to the operating system, which may keep them in memory for a while. If
 * the power is cut in that time, a "latched" write can be lost, and the kill switch's latch must survive. So a write asks the disk to
 * take the bytes (`sync` / `fsync`) before it is closed, and the store renames the file only after that, so the new file is on the disk
 * before it replaces the old one.
 *
 * Nothing is swallowed: a failed open, write, flush or close rejects (or throws), and a failed close after a good write still does. The
 * handle or descriptor is always closed, even when the write or the flush failed; then the write or flush error is the one reported, and
 * the close error is dropped, because the store decides what to do (retry or not) from the first error's code. `rename`, `unlink`, `unlinkSync` and the reads (`readFileSync`
 * too, which the last attempt at quit uses to see an existing marker) pass straight through, so the store sees the error codes unchanged (it retries on EPERM, EBUSY and EACCES, and treats ENOENT as missing).
 */
import * as fsp from 'node:fs/promises';
import * as fs from 'node:fs';
import type { LatchFileIo } from './latch';

/** The part of a node file handle this uses. */
export interface LatchFileHandle {
  writeFile(text: string, encoding: 'utf8'): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** The node functions this uses; tests pass fakes. */
export interface NodeLatchFsDeps {
  open(path: string, flags: 'w'): Promise<LatchFileHandle>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  readFileSync(path: string, encoding: 'utf8'): string;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  openSync(path: string, flags: 'w'): number;
  writeFileSync(fd: number, text: string, encoding: 'utf8'): void;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
  unlinkSync(path: string): void;
}

const realDeps: NodeLatchFsDeps = {
  open: (path, flags) => fsp.open(path, flags),
  readFile: (path, encoding) => fsp.readFile(path, encoding),
  readFileSync: (path, encoding) => fs.readFileSync(path, encoding),
  rename: (from, to) => fsp.rename(from, to),
  unlink: (path) => fsp.unlink(path),
  openSync: (path, flags) => fs.openSync(path, flags),
  writeFileSync: (fd, text, encoding) => fs.writeFileSync(fd, text, encoding),
  fsyncSync: (fd) => fs.fsyncSync(fd),
  closeSync: (fd) => fs.closeSync(fd),
  unlinkSync: (path) => fs.unlinkSync(path),
};

/** The latch store's file operations on the real disk; every write is flushed before it resolves. */
export function createNodeLatchFileIo(deps: NodeLatchFsDeps = realDeps): LatchFileIo {
  return {
    readFile: (path) => deps.readFile(path, 'utf8'),
    readFileSync: (path) => deps.readFileSync(path, 'utf8'),
    async writeFile(path, text) {
      const handle = await deps.open(path, 'w');
      try {
        await handle.writeFile(text, 'utf8');
        await handle.sync();
      } catch (err) {
        try {
          await handle.close();
        } catch {
          // The write or flush error is the one to report: the store decides what to do from its code.
        }
        throw err;
      }
      await handle.close();
    },
    rename: (from, to) => deps.rename(from, to),
    unlink: (path) => deps.unlink(path),
    writeFileSync(path, text) {
      const fd = deps.openSync(path, 'w');
      try {
        deps.writeFileSync(fd, text, 'utf8');
        deps.fsyncSync(fd);
      } catch (err) {
        try {
          deps.closeSync(fd);
        } catch {
          // The write or flush error is the one to report: the store decides what to do from its code.
        }
        throw err;
      }
      deps.closeSync(fd);
    },
    unlinkSync: (path) => deps.unlinkSync(path),
  };
}
