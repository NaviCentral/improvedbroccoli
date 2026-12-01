/**
 * The file pieces main's small state files share: the trading lock (trading-lock.ts) and the order groups' file (order-groups-file.ts).
 * Each store writes a temporary file and renames it over its file, tries a busy file again and cuts every operation off after a time
 * limit; this module holds only the file operations they are given and the numbers they default to. Main passes the real operations
 * (state-file-node-io.ts), tests a fake.
 */

/** The file operations a store needs; main passes node:fs/promises with a flush (state-file-node-io.ts), tests a fake. */
export interface StateFileIo {
  readFile(path: string): Promise<string>;
  /** Main's version flushes the content to disk before it resolves. */
  writeFile(path: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Removes a file. */
  unlink(path: string): Promise<void>;
  /** For a last attempt at quit only. Reads as UTF-8; throws with the error's code (ENOENT for a missing file). */
  readFileSync(path: string): string;
  /** For a last attempt at quit only (the trading lock's `lockSync`); main's version flushes the content to disk before it returns. */
  writeFileSync(path: string, text: string): void;
  unlinkSync(path: string): void;
}

/** How long one file operation may take before it is given up on (milliseconds). */
export const OP_TIMEOUT_MS = 5000;

/** How often a read that failed, or a write, rename or removal the system refused as busy, is tried (in all), and the pause between tries. */
export const TRIES = 5;
export const RETRY_MS = 50;
