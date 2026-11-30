/**
 * `snapshots.jsonl` in the data folder: the track record's append-only copy, one snapshot per line,
 * beside its row in `marketdata.db`. Snapshots can't be fetched again, so each copy can rebuild the other: at start, `reconcile`
 * adds to each what the other lacks.
 *
 * The file is only ever appended to. A line that can't be read is skipped and counted, never rewritten or removed: it may be the
 * only trace of a snapshot, and the owner can still look at it by hand. (A rewrite would also need the atomic-replace dance that
 * `JsonFileStore` does; an append needs none, and a power cut can at worst tear the last line.)
 */
import { createReadStream } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import type { TrackSnapshot } from '@improvedbroccoli/protocol';
import { keyText, parseTrackSnapshot, snapshotKey, toRow, type SnapshotKey, type SnapshotRow } from './snapshot-format';

export const SNAPSHOT_FILE = 'snapshots.jsonl';
/** How many keys or rows go to the store in one call, so a message over the worker boundary stays small. */
const CHUNK = 500;

/** The part of the store that reconciliation uses. Each call may be asynchronous (the storage workers). */
export interface SnapshotStore {
  snapshotKeys(): Promise<SnapshotKey[]>;
  snapshotRows(keys: SnapshotKey[]): Promise<SnapshotRow[]>;
  insertSnapshots(rows: SnapshotRow[]): Promise<number>;
}

export interface SnapshotFileOptions {
  dir: string;
  /** A fixed phrase about something that went wrong (counts only: no paths, no contents). */
  log?: (msg: string) => void;
}

export interface ReconcileResult {
  addedToDb: number;
  appendedToFile: number;
  /** File lines and database payloads that could not be read and were skipped. */
  bad: number;
}

export class SnapshotFile {
  private readonly file: string;
  /** Appends run one at a time, in the order asked, so two callers' lines never interleave. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly opts: SnapshotFileOptions) {
    this.file = path.join(opts.dir, SNAPSHOT_FILE);
  }

  /** Adds one line per snapshot to the end of the file, and returns once they are flushed to disk. Never rewrites what is there. */
  append(snapshots: TrackSnapshot[]): Promise<void> {
    if (snapshots.length === 0) return this.queue;
    const text = snapshots.map((s) => `${JSON.stringify(s)}\n`).join('');
    const run = this.queue.then(() => this.write(text));
    // A failed append must not stop the ones after it; the caller of this one still sees the failure.
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async write(text: string): Promise<void> {
    await mkdir(this.opts.dir, { recursive: true });
    // 'a+': every write goes to the end, and the last byte can be read first.
    const handle = await open(this.file, 'a+');
    try {
      const { size } = await handle.stat();
      let lead = '';
      if (size > 0) {
        // A last line with no newline is a write that was cut short (a crash, a power cut). Without a newline first, the new line
        // would be glued to it and both would be lost; with one, only the torn line is.
        const last = Buffer.alloc(1);
        await handle.read(last, 0, 1, size - 1);
        if (last[0] !== 0x0a) lead = '\n';
      }
      await handle.appendFile(lead + text, 'utf8');
      // Flushed to disk before the caller goes on: the snapshot can't be taken again.
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /**
   * The file's lines, one at a time, as they are read: the whole file is never held in memory (it is never pruned, and a
   * string over about 512 MB can't be read at all). Only the unfinished end of the last chunk read (`rest`, the start of a line whose
   * end is in the next chunk) and the lines of the current chunk are held. A missing file has no lines. Split on `\n` only, as the file is written (a lone CR is not a line end).
   */
  private async *lines(): AsyncGenerator<string> {
    const stream = createReadStream(this.file, { encoding: 'utf8' });
    let rest = '';
    let first = true;
    try {
      for await (const part of stream as AsyncIterable<string>) {
        let chunk = part;
        // Some tools write a UTF-8 byte-order mark at the start of a file (PowerShell 5.1's `Out-File -Encoding UTF8`, for instance), which would make line 1 "not JSON" and lose its snapshot.
        if (first && chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
        first = false;
        const pieces = (rest + chunk).split('\n');
        rest = pieces.pop() ?? '';
        yield* pieces;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    } finally {
      stream.destroy();
    }
    yield rest; // the last line, with no newline after it if it was torn
  }

  /**
   * Calls `each` for every readable snapshot in the file, in file order, one at a time, and returns how many lines were skipped.
   * A missing file is an empty one.
   */
  private async scan(each: (snapshot: TrackSnapshot) => void | Promise<void>): Promise<number> {
    await this.queue; // an append asked for earlier is read
    let bad = 0;
    for await (const line of this.lines()) {
      const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (trimmed.trim() === '') continue; // the end of the file, or a blank line: nothing was lost
      let parsed: TrackSnapshot | null = null;
      try {
        parsed = parseTrackSnapshot(JSON.parse(trimmed));
      } catch {
        /* not JSON: counted below */
      }
      if (parsed) await each(parsed);
      else bad++;
    }
    if (bad > 0) this.opts.log?.(`snapshots file: ${bad} line${bad === 1 ? '' : 's'} could not be read and ${bad === 1 ? 'was' : 'were'} skipped`);
    return bad;
  }

  /**
   * Every readable snapshot in the file, in file order, and how many lines were skipped. A missing file is an empty one. This holds
   * them all, so the start does not use it (`reconcile` streams); it is for tests and the owner's tools.
   */
  async readAll(): Promise<{ snapshots: TrackSnapshot[]; bad: number }> {
    const snapshots: TrackSnapshot[] = [];
    const bad = await this.scan((s) => void snapshots.push(s));
    return { snapshots, bad };
  }

  /**
   * At start: each copy gets what the other lacks. Snapshots in the file that the database doesn't have are inserted; rows in the
   * database that the file doesn't have are appended to the file, parsed from their payload. A second run adds nothing.
   * A payload that doesn't parse, or whose key isn't its row's, is counted and skipped (appending it would make the same line
   * "missing" again at every start).
   *
   * It must run before the service saves anything: it compares the two copies as they stand at start, and a snapshot saved while
   * it runs could be appended twice or missed. The wiring guarantees that: the service is started only after it returns.
   */
  async reconcile(store: SnapshotStore): Promise<ReconcileResult> {
    await this.queue;
    // The database's keys are read before the file's rows go in, so what was just added is not appended straight back.
    const dbKeys = await store.snapshotKeys();
    const inDb = new Set(dbKeys.map(keyText));

    // The file is read line by line: only its keys are kept, and a snapshot is held only until its chunk goes in.
    const fileKeys = new Set<string>();
    let addedToDb = 0;
    let missingInDb: SnapshotRow[] = [];
    const badLines = await this.scan(async (s) => {
      const text = keyText(snapshotKey(s));
      if (fileKeys.has(text)) return; // the same snapshot twice in the file: the first one counts
      fileKeys.add(text);
      if (inDb.has(text)) return;
      missingInDb.push(toRow(s));
      if (missingInDb.length >= CHUNK) {
        addedToDb += await store.insertSnapshots(missingInDb);
        missingInDb = [];
      }
    });
    if (missingInDb.length > 0) addedToDb += await store.insertSnapshots(missingInDb);

    // Rows are read and appended one chunk at a time, so a lost file is rebuilt without ever holding one string for the
    // whole database (a string over about 512 MB can't be built, and the start would fail for good). The file is still only appended to.
    let badRows = 0;
    let appendedToFile = 0;
    const missingInFile = dbKeys.filter((k) => !fileKeys.has(keyText(k)));
    for (let i = 0; i < missingInFile.length; i += CHUNK) {
      const toAppend: TrackSnapshot[] = [];
      for (const r of await store.snapshotRows(missingInFile.slice(i, i + CHUNK))) {
        const s = readPayload(r);
        if (s) toAppend.push(s);
        else badRows++;
      }
      await this.append(toAppend);
      appendedToFile += toAppend.length;
    }
    if (badRows > 0) this.opts.log?.(`snapshots file: ${badRows} database row${badRows === 1 ? '' : 's'} could not be read and ${badRows === 1 ? 'was' : 'were'} skipped`);
    return { addedToDb, appendedToFile, bad: badLines + badRows };
  }
}

/** The snapshot in a row's payload, if it is a good one and is the one the row's key says. */
function readPayload(row: SnapshotRow): TrackSnapshot | null {
  let parsed: TrackSnapshot | null;
  try {
    parsed = parseTrackSnapshot(JSON.parse(row.payload));
  } catch {
    return null;
  }
  return parsed && keyText(snapshotKey(parsed)) === keyText(row) ? parsed : null;
}
