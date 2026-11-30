/**
 * Opening Kalshi's yearly transactions CSV for the records check (the records phase's step 4): Windows' Open dialog, then the file read as UTF-8 text and
 * handed to the page. Electron's dialog and the file system are passed in, so it is tested in Node. Nothing from the file is ever logged (no path, name,
 * size or content), and a refusal never carries the OS's text, which holds the path.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { MAX_RECORDS_FILE_BYTES, type RecordsFileOutcome } from '@improvedbroccoli/protocol';

export const RECORDS_FILE_OPEN_CHANNEL = 'improvedbroccoli:records-file:open';

export interface RecordsFileDeps {
  /** Windows' Open dialog for a .csv file; null on cancel. */
  pickFile: () => Promise<string | null>;
  fs: {
    /** The file's size in bytes, or null when it can't be read. */
    size(p: string): Promise<number | null>;
    readText(p: string): Promise<string>;
  };
}

export interface RecordsFile {
  open(): Promise<RecordsFileOutcome | null>;
}

/** The real file system. */
export const nodeRecordsFileFs: RecordsFileDeps['fs'] = {
  async size(p) {
    try {
      return (await fsp.stat(p)).size;
    } catch {
      return null;
    }
  },
  readText: (p) => fsp.readFile(p, 'utf8'),
};

export function createRecordsFile({ pickFile, fs }: RecordsFileDeps): RecordsFile {
  async function open(): Promise<RecordsFileOutcome | null> {
    try {
      const file = await pickFile();
      if (typeof file !== 'string' || file.length === 0) return null;
      const size = await fs.size(file);
      if (size === null) return { refused: "That file couldn't be read." };
      if (size > MAX_RECORDS_FILE_BYTES) return { refused: "That file is over 20 MB; Kalshi's yearly transactions file is far smaller." };
      return { name: path.basename(file), text: await fs.readText(file) };
    } catch {
      return { refused: "That file couldn't be read." };
    }
  }
  return { open };
}

export interface RecordsFileHandlerDeps<E> {
  /** `ipcMain.handle`. */
  handle: (channel: string, listener: (event: E, ...args: unknown[]) => unknown) => void;
  /** The sender check (see `isTrustedMainEvent` in `url-guard.ts`). */
  isTrusted: (event: E) => boolean;
  recordsFile: RecordsFile;
}

/** Registers the handler behind `window.improvedbroccoli.recordsFile`; it answers only the main window's page (null otherwise). */
export function registerRecordsFileHandlers<E>({ handle, isTrusted, recordsFile }: RecordsFileHandlerDeps<E>): void {
  handle(RECORDS_FILE_OPEN_CHANNEL, (e) => (isTrusted(e) ? recordsFile.open() : null));
}
