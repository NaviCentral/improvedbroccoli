import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TrackSnapshot } from '@improvedbroccoli/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { MarketDataStore } from '../storage/store';
import { asyncApi } from '../storage/testing';
import { SNAPSHOT_FILE, SnapshotFile, type SnapshotStore } from './snapshot-file';
import { keyText, snapshotKey, toRow, type SnapshotKey, type SnapshotRow } from './snapshot-format';
import { useTempDir } from '../test-support/temp-dir';

let store: MarketDataStore | undefined;
const tmp = useTempDir('improvedbroccoli-snapfile-');
afterEach(async () => {
  try {
    store?.close();
  } catch {
    /* closed by the test */
  }
  store = undefined;
});

const NOW = 1_800_000_000;
const snap = (event: string, horizonSec: number, extra: Partial<TrackSnapshot> = {}): TrackSnapshot => ({
  v: 1,
  eventTicker: event,
  seriesTicker: 'KXSYN',
  horizonSec,
  closeTs: NOW,
  takenTs: NOW - horizonSec,
  requestedAtMs: (NOW - horizonSec) * 1000,
  observed: true,
  notObservedReason: null,
  proof: { kind: 'proven' },
  method: 'power',
  markets: [{ ticker: `${event}-B50`, strikeLo: 50, strikeHi: 60, yesBid: 4100, yesAsk: 4300, probability: 0.42 }],
  distribution: [{ lo: 50, hi: 60, p: 1 }],
  ...extra,
});
const missed = (event: string, horizonSec: number): TrackSnapshot =>
  snap(event, horizonSec, { observed: false, notObservedReason: 'closed', requestedAtMs: null, proof: null, method: null, markets: [], distribution: null });

const file = () => tmp.file(SNAPSHOT_FILE);
const fileBytes = () => readFile(file());
const makeStore = async () => {
  store = await MarketDataStore.open(tmp.file('db'), 'production');
  return asyncApi(store);
};
const noMessages = () => {
  const lines: string[] = [];
  return { lines, log: (m: string) => lines.push(m) };
};

describe('SnapshotFile', () => {
  it('appends one line per snapshot and reads them back in order, never rewriting the file', async () => {
    const f = new SnapshotFile({ dir: tmp.dir });
    await f.append([snap('KXSYN-1', 60), missed('KXSYN-1', 3600)]);
    const afterFirst = await fileBytes();
    expect(afterFirst.toString('utf8').split('\n')).toHaveLength(3); // two lines and the end of the last
    await f.append([snap('KXSYN-2', 60)]);
    const afterSecond = await fileBytes();
    expect(afterSecond.subarray(0, afterFirst.length).equals(afterFirst)).toBe(true); // only added to
    const read = await f.readAll();
    expect(read.bad).toBe(0);
    expect(read.snapshots).toEqual([snap('KXSYN-1', 60), missed('KXSYN-1', 3600), snap('KXSYN-2', 60)]);
    // A new instance reads the same file.
    expect((await new SnapshotFile({ dir: tmp.dir }).readAll()).snapshots).toHaveLength(3);
  });

  it('an empty append writes nothing, and the folder is created when it is missing', async () => {
    const inner = tmp.file('not', 'yet');
    const f = new SnapshotFile({ dir: inner });
    await f.append([]);
    await expect(readFile(path.join(inner, SNAPSHOT_FILE))).rejects.toThrow();
    await f.append([snap('KXSYN-1', 60)]);
    expect((await f.readAll()).snapshots).toHaveLength(1);
  });

  it('appends made at once keep their lines whole and in the order asked', async () => {
    const f = new SnapshotFile({ dir: tmp.dir });
    await Promise.all([1, 2, 3, 4, 5].map((n) => f.append([snap(`KXSYN-${n}`, 60), snap(`KXSYN-${n}`, 3600)])));
    const read = await f.readAll();
    expect(read.bad).toBe(0);
    expect(read.snapshots.map((s) => `${s.eventTicker}/${s.horizonSec}`)).toEqual(
      [1, 2, 3, 4, 5].flatMap((n) => [`KXSYN-${n}/60`, `KXSYN-${n}/3600`]),
    );
  });

  it('a file that starts with a byte-order mark (as Notepad saves it) keeps its first line', async () => {
    const lines = [snap('KXSYN-1', 60), snap('KXSYN-2', 60)].map((s) => JSON.stringify(s)).join('\r\n') + '\r\n';
    await writeFile(file(), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(lines, 'utf8')]));
    const read = await new SnapshotFile({ dir: tmp.dir }).readAll();
    expect(read.bad).toBe(0);
    expect(read.snapshots.map((s) => s.eventTicker)).toEqual(['KXSYN-1', 'KXSYN-2']);
  });

  it('an append that fails is told to its caller, and the appends after it still go through', async () => {
    const f = new SnapshotFile({ dir: tmp.dir });
    await mkdir(file()); // a folder where the file belongs: it can't be opened for appending
    await expect(f.append([snap('KXSYN-1', 60)])).rejects.toThrow();
    await rm(file(), { recursive: true });
    await f.append([snap('KXSYN-2', 60)]);
    expect((await f.readAll()).snapshots.map((s) => s.eventTicker)).toEqual(['KXSYN-2']);
  });

  it('puts whole lines one after another with no blank line between appends', async () => {
    const f = new SnapshotFile({ dir: tmp.dir });
    await f.append([snap('KXSYN-1', 60)]);
    await f.append([snap('KXSYN-2', 60), snap('KXSYN-3', 60)]);
    expect((await fileBytes()).toString('utf8')).toBe([1, 2, 3].map((n) => `${JSON.stringify(snap(`KXSYN-${n}`, 60))}\n`).join(''));
  });

  it('a read includes an append asked for just before it', async () => {
    const f = new SnapshotFile({ dir: tmp.dir });
    void f.append([snap('KXSYN-1', 60)]);
    expect((await f.readAll()).snapshots).toHaveLength(1);
  });

  it('a file that cannot be read is an error, not an empty file', async () => {
    await mkdir(file()); // a folder where the file belongs: reading it fails with something other than "no such file"
    await expect(new SnapshotFile({ dir: tmp.dir }).readAll()).rejects.toThrow();
  });

  it('a line of only white space is nothing, and a read that finds nothing wrong says nothing', async () => {
    await writeFile(file(), `   \n\t\n${JSON.stringify(snap('KXSYN-1', 60))}\n\r\n`);
    const { lines, log } = noMessages();
    expect(await new SnapshotFile({ dir: tmp.dir, log }).readAll()).toMatchObject({ bad: 0, snapshots: [{ eventTicker: 'KXSYN-1' }] });
    expect(lines).toEqual([]);
  });

  it('a read leaves a torn last line where it is', async () => {
    const text = `${JSON.stringify(snap('KXSYN-1', 60))}\n{"v":1,"eventTicker":"KXSYN-2","hor`;
    await writeFile(file(), text);
    expect(await new SnapshotFile({ dir: tmp.dir }).readAll()).toMatchObject({ bad: 1, snapshots: [{ eventTicker: 'KXSYN-1' }] });
    expect((await fileBytes()).toString('utf8')).toBe(text);
  });

  it('a missing file is an empty one', async () => {
    const { lines, log } = noMessages();
    expect(await new SnapshotFile({ dir: tmp.dir, log }).readAll()).toEqual({ snapshots: [], bad: 0 });
    expect(lines).toEqual([]);
  });

  it('a damaged line in the middle is skipped and counted, and the file is left byte for byte as it was', async () => {
    const good = (n: number) => JSON.stringify(snap(`KXSYN-${n}`, 60));
    const wrongShape = JSON.stringify({ ...snap('KXSYN-9', 60), observed: 'yes' });
    const text = [good(1), '{"v":1,"eventTicker":"KXSYN-2","hor', 'not json at all', good(3), wrongShape, '', good(4), ''].join('\n');
    await writeFile(file(), text);
    const { lines, log } = noMessages();
    const f = new SnapshotFile({ dir: tmp.dir, log });
    const read = await f.readAll();
    expect(read.snapshots.map((s) => s.eventTicker)).toEqual(['KXSYN-1', 'KXSYN-3', 'KXSYN-4']);
    expect(read.bad).toBe(3); // the blank line is not damage
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(tmp.dir); // counts only, no paths
    expect((await fileBytes()).toString('utf8')).toBe(text);
  });

  it('the log of damaged lines carries no line text and no folder, whether a line is not JSON, torn or the wrong shape', async () => {
    const marker = 'MARKER-7f3a9c';
    const good = JSON.stringify(snap('KXSYN-1', 60));
    const wrongShape = JSON.stringify({ ...snap('KXSYN-2', 60), observed: marker });
    const text = [good, `${marker} is not json`, `{"v":1,"eventTicker":"${marker}","hor`, wrongShape, `{"a":"${marker}"`].join('\n');
    await writeFile(file(), text);
    const { lines, log } = noMessages();
    const read = await new SnapshotFile({ dir: tmp.dir, log }).readAll();
    expect(read.bad).toBe(4);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain(marker);
      expect(line).not.toContain(tmp.dir);
    }
  });

  it('a torn last line (no newline) is kept as it is, and the next append starts on a line of its own', async () => {
    const torn = '{"v":1,"eventTicker":"KXSYN-1","horiz';
    await writeFile(file(), `${JSON.stringify(snap('KXSYN-0', 60))}\n${torn}`);
    const f = new SnapshotFile({ dir: tmp.dir });
    await f.append([snap('KXSYN-2', 60)]);
    const read = await f.readAll();
    expect(read.snapshots.map((s) => s.eventTicker)).toEqual(['KXSYN-0', 'KXSYN-2']);
    expect(read.bad).toBe(1);
    expect((await fileBytes()).toString('utf8')).toContain(`\n${torn}\n`); // the torn line is still there, whole
  });

  it('lines ending in CR LF are read', async () => {
    await writeFile(file(), `${JSON.stringify(snap('KXSYN-1', 60))}\r\n${JSON.stringify(snap('KXSYN-2', 60))}\r\n`);
    expect(await new SnapshotFile({ dir: tmp.dir }).readAll()).toMatchObject({ bad: 0, snapshots: [{ eventTicker: 'KXSYN-1' }, { eventTicker: 'KXSYN-2' }] });
  });
});

describe('SnapshotFile.reconcile', () => {
  it('each copy gets what the other lacks, and a second run adds nothing', async () => {
    const api = await makeStore();
    const f = new SnapshotFile({ dir: tmp.dir });
    const onlyFile = [snap('KXSYN-1', 60), missed('KXSYN-1', 3600)];
    const onlyDb = [snap('KXSYN-2', 60), snap('KXSYN-3', 60)];
    const both = snap('KXSYN-4', 60);
    await f.append([...onlyFile, both]);
    await api.insertSnapshots([...onlyDb, both].map(toRow));

    expect(await f.reconcile(api)).toEqual({ addedToDb: 2, appendedToFile: 2, bad: 0 });

    const inFile = (await f.readAll()).snapshots;
    const inDb = await api.snapshotKeys();
    const all = [...onlyFile, ...onlyDb, both].map((s) => keyText(snapshotKey(s)));
    expect(new Set(inFile.map((s) => keyText(snapshotKey(s))))).toEqual(new Set(all));
    expect(new Set(inDb.map(keyText))).toEqual(new Set(all));
    expect(inFile).toHaveLength(5); // nothing twice
    // What came from the database is the same snapshot, and what came from the file is the same row.
    expect(inFile).toEqual(expect.arrayContaining([...onlyFile, ...onlyDb, both]));
    expect(await api.snapshotRows(onlyFile.map((s) => snapshotKey(s)))).toEqual(onlyFile.map(toRow));

    const before = await fileBytes();
    expect(await f.reconcile(api)).toEqual({ addedToDb: 0, appendedToFile: 0, bad: 0 });
    expect((await fileBytes()).equals(before)).toBe(true);
    expect(await api.snapshotKeys()).toHaveLength(5);
  });

  it('an empty file and a database that has rows gives the file its copy, and the reverse', async () => {
    const api = await makeStore();
    const f = new SnapshotFile({ dir: tmp.dir });
    await api.insertSnapshots([toRow(snap('KXSYN-1', 60))]);
    expect(await f.reconcile(api)).toEqual({ addedToDb: 0, appendedToFile: 1, bad: 0 });

    const other = await new SnapshotFile({ dir: tmp.file('other') });
    await other.append([snap('KXSYN-2', 60)]);
    expect(await other.reconcile(api)).toEqual({ addedToDb: 1, appendedToFile: 1, bad: 0 });
    expect(await api.snapshotKeys()).toHaveLength(2);
  });

  it('a file with nothing in it and an empty database stay empty', async () => {
    const api = await makeStore();
    expect(await new SnapshotFile({ dir: tmp.dir }).reconcile(api)).toEqual({ addedToDb: 0, appendedToFile: 0, bad: 0 });
    await expect(fileBytes()).rejects.toThrow(); // no file is made for nothing
  });

  it('counts a damaged line and a database payload it cannot use, skips both, and does not repeat them as new', async () => {
    const api = await makeStore();
    const f = new SnapshotFile({ dir: tmp.dir });
    await writeFile(file(), `${JSON.stringify(snap('KXSYN-1', 60))}\nbroken line\n`);
    const before = await fileBytes();
    const rotten = { ...toRow(snap('KXSYN-2', 60)), payload: '{"v":1' }; // not JSON
    const wrongKey = { ...toRow(snap('KXSYN-3', 60)), payload: JSON.stringify(snap('KXSYN-9', 60)) }; // a payload for another key
    await api.insertSnapshots([rotten, wrongKey, toRow(snap('KXSYN-4', 60))]);

    expect(await f.reconcile(api)).toEqual({ addedToDb: 1, appendedToFile: 1, bad: 3 });
    const after = (await fileBytes()).toString('utf8');
    expect(after.startsWith(before.toString('utf8'))).toBe(true); // the damaged line is still where it was
    expect((await f.readAll()).snapshots.map((s) => s.eventTicker)).toEqual(['KXSYN-1', 'KXSYN-4']);
    // The rows that couldn't be read stay in the database for the owner; the next start counts them again but adds nothing.
    expect(await api.snapshotKeys()).toHaveLength(4);
    expect(await f.reconcile(api)).toEqual({ addedToDb: 0, appendedToFile: 0, bad: 3 });
  });

  it('works over many snapshots (more than one batch each way)', async () => {
    const api = await makeStore();
    const f = new SnapshotFile({ dir: tmp.dir });
    const fromFile = Array.from({ length: 620 }, (_, n) => snap(`KXSYN-F${n}`, 60));
    const fromDb = Array.from({ length: 530 }, (_, n) => snap(`KXSYN-D${n}`, 60));
    await f.append(fromFile);
    await api.insertSnapshots(fromDb.map(toRow));
    expect(await f.reconcile(api)).toEqual({ addedToDb: 620, appendedToFile: 530, bad: 0 });
    expect((await f.readAll()).snapshots).toHaveLength(1150);
    expect(await api.snapshotKeys()).toHaveLength(1150);
  });

  it('a file of many lines is read line by line: only the missing snapshots are inserted, in chunks, and the counts are right', async () => {
    const inserts: number[] = [];
    const inDb = Array.from({ length: 700 }, (_, n) => snap(`KXSYN-K${n}`, 60));
    const missing = Array.from({ length: 1200 }, (_, n) => snap(`KXSYN-M${n}`, 60));
    // Known and missing lines are mixed, a snapshot is twice in the file, and one line is damaged.
    const lines = [...inDb, ...missing, missing[0]!, missing[5]!].map((s) => JSON.stringify(s));
    lines.splice(300, 0, 'broken line');
    await writeFile(file(), lines.join('\n') + '\n');
    const before = await fileBytes();
    const store: SnapshotStore = {
      snapshotKeys: async () => inDb.map(snapshotKey),
      snapshotRows: async (keys) => keys.map((k) => toRow(inDb.find((s) => keyText(snapshotKey(s)) === keyText(k))!)),
      insertSnapshots: async (rows) => {
        inserts.push(rows.length);
        return rows.length;
      },
    };
    expect(await new SnapshotFile({ dir: tmp.dir }).reconcile(store)).toEqual({ addedToDb: 1200, appendedToFile: 0, bad: 1 });
    expect(inserts.reduce((a, b) => a + b, 0)).toBe(1200); // none of the 700 the database has, none twice
    expect(Math.max(...inserts)).toBeLessThanOrEqual(500);
    expect(inserts.length).toBeGreaterThan(1);
    expect((await fileBytes()).equals(before)).toBe(true); // the file is not touched
  });

  it('a file with a byte-order mark, CR LF line ends and a torn last line goes through the reconcile: its lines count, the torn one is kept', async () => {
    const api = await makeStore();
    const torn = '{"v":1,"eventTicker":"KXSYN-3","hor';
    const text = [snap('KXSYN-1', 60), snap('KXSYN-2', 60)].map((s) => `${JSON.stringify(s)}\r\n`).join('') + torn;
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);
    await writeFile(file(), bytes);
    await api.insertSnapshots([toRow(snap('KXSYN-4', 60))]);
    expect(await new SnapshotFile({ dir: tmp.dir }).reconcile(api)).toEqual({ addedToDb: 2, appendedToFile: 1, bad: 1 });
    expect((await api.snapshotKeys()).map((k) => k.eventTicker).sort()).toEqual(['KXSYN-1', 'KXSYN-2', 'KXSYN-4']);
    const after = await fileBytes();
    expect(after.subarray(0, bytes.length).equals(bytes)).toBe(true); // only added to
    expect(after.toString('utf8')).toContain(`${torn}\n${JSON.stringify(snap('KXSYN-4', 60))}\n`); // the torn line is whole, the new one on its own line
  });

  // The stream's default chunk is 64 KiB, so byte 65536 of the file must fall inside a multi-byte character for this to
  // test the decoder: a ticker is padded until it does, the offsets worked out here with Buffer.byteLength.
  it.each(['é', '€', '😀'])('a line cut in the middle of %s by a chunk boundary is read whole', async (ch) => {
    const api = await makeStore();
    const BOUNDARY = 65536;
    // The test's offsets assume this default: if Node's changes, it says so here instead of passing without testing the decoder.
    await writeFile(file(), '');
    const probe = createReadStream(file(), { encoding: 'utf8' });
    expect(probe.readableHighWaterMark).toBe(BOUNDARY);
    probe.destroy();
    const ticker = (pad: number, n: number) => `KXSYN-${'a'.repeat(pad)}${ch}-${n}`;
    const lineOf = (e: TrackSnapshot) => `${JSON.stringify(e)}
`;
    const plain = (n: number) => snap(`KXSYN-P${n}`, 60);
    // The bytes before the character in the special line, with no padding; then plain lines until the padding needed is not negative.
    const json0 = JSON.stringify(snap(ticker(0, 0), 60));
    const inLine = Buffer.byteLength(json0.slice(0, json0.indexOf(ch)));
    const before: TrackSnapshot[] = [];
    let bytes = 0;
    while (bytes + Buffer.byteLength(lineOf(plain(before.length))) + inLine < BOUNDARY - 1) {
      before.push(plain(before.length));
      bytes += Buffer.byteLength(lineOf(before[before.length - 1]!));
    }
    const pad = BOUNDARY - 1 - bytes - inLine; // the character's first byte is at BOUNDARY - 1, so the boundary is inside it
    const special = snap(ticker(pad, 1), 60);
    const after = Array.from({ length: 5 }, (_, n) => snap(ticker(0, 100 + n), 60));
    const all = [...before, special, ...after];
    const text = all.map(lineOf).join('');
    const start = Buffer.byteLength(text.slice(0, text.indexOf(ch)));
    expect(start).toBe(BOUNDARY - 1);
    expect(Buffer.byteLength(ch)).toBeGreaterThan(1);
    await writeFile(file(), text);

    const result = await new SnapshotFile({ dir: tmp.dir }).reconcile(api);
    expect(result).toEqual({ addedToDb: all.length, appendedToFile: 0, bad: 0 });
    // The tickers stored are the originals, not the replacement characters a split character would be read as.
    expect((await api.snapshotKeys()).map((k) => k.eventTicker).sort()).toEqual(all.map((e) => e.eventTicker).sort());
  });

  it('rows missing from the file are appended a chunk at a time, in order, and the file is only added to', async () => {
    const rows = Array.from({ length: 1200 }, (_, n) => snap(`KXSYN-D${n}`, 60));
    const known = snap('KXSYN-KNOWN', 60);
    const torn = '{"v":1,"eventTicker":"KXSYN-T","hor';
    await writeFile(file(), `${JSON.stringify(known)}
${torn}`); // a torn last line: it gets its newline before the first chunk
    const before = await fileBytes();
    const byKey = new Map([...rows, known].map((r) => [keyText(snapshotKey(r)), toRow(r)]));
    const fake: SnapshotStore = {
      snapshotKeys: async () => [known, ...rows].map(snapshotKey),
      snapshotRows: async (keys) => keys.map((k) => byKey.get(keyText(k))!),
      insertSnapshots: async (r) => r.length,
    };
    const f = new SnapshotFile({ dir: tmp.dir });
    const sizes: number[] = [];
    const realAppend = f.append.bind(f);
    f.append = (snapshots) => {
      sizes.push(snapshots.length);
      return realAppend(snapshots);
    };
    expect(await f.reconcile(fake)).toEqual({ addedToDb: 0, appendedToFile: 1200, bad: 1 });
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(500);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(1200);
    const after = await fileBytes();
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
    expect(after.subarray(before.length).toString('utf8')).toBe(`
${rows.map((r) => `${JSON.stringify(r)}
`).join('')}`);
  });

  it('an append that fails midway is run again: no row is lost, none is appended twice, and the file is only added to', async () => {
    const rows = Array.from({ length: 1200 }, (_, n) => snap(`KXSYN-F${n}`, 60));
    const known = snap('KXSYN-KNOWN', 60);
    await writeFile(file(), `${JSON.stringify(known)}
`);
    const before = await fileBytes();
    const byKey = new Map([...rows, known].map((r) => [keyText(snapshotKey(r)), toRow(r)]));
    const fake: SnapshotStore = {
      snapshotKeys: async () => [known, ...rows].map(snapshotKey),
      snapshotRows: async (keys) => keys.map((k) => byKey.get(keyText(k))!),
      insertSnapshots: async (r) => r.length,
    };
    const f = new SnapshotFile({ dir: tmp.dir });
    const realAppend = f.append.bind(f);
    let calls = 0;
    f.append = (snapshots) => {
      calls++;
      return calls === 2 ? Promise.reject(new Error('disk full')) : realAppend(snapshots);
    };
    await expect(f.reconcile(fake)).rejects.toThrow('disk full'); // the first chunk (500 rows) is in the file, the second is not
    expect((await new SnapshotFile({ dir: tmp.dir }).readAll()).snapshots).toHaveLength(501);

    const second = new SnapshotFile({ dir: tmp.dir });
    expect(await second.reconcile(fake)).toEqual({ addedToDb: 0, appendedToFile: 700, bad: 0 });
    const { snapshots, bad } = await second.readAll();
    expect(bad).toBe(0);
    expect(snapshots.map((s) => s.eventTicker).sort()).toEqual(['KXSYN-KNOWN', ...rows.map((r) => r.eventTicker)].sort()); // every row once
    const after = await fileBytes();
    expect(after.subarray(0, before.length).equals(before)).toBe(true); // only added to
    expect(await second.reconcile(fake)).toEqual({ addedToDb: 0, appendedToFile: 0, bad: 0 });
  });

  it('a database payload of the right key but the wrong shape is not used, and says so once', async () => {
    const api = await makeStore();
    const { lines, log } = noMessages();
    const f = new SnapshotFile({ dir: tmp.dir, log });
    const base = snap('KXSYN-1', 60);
    await api.insertSnapshots([{ ...toRow(base), payload: JSON.stringify({ ...base, observed: 'yes' }) }]);
    expect(await f.reconcile(api)).toEqual({ addedToDb: 0, appendedToFile: 0, bad: 1 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('KXSYN');
  });

  it('a run with nothing wrong says nothing', async () => {
    const api = await makeStore();
    const { lines, log } = noMessages();
    const f = new SnapshotFile({ dir: tmp.dir, log });
    await f.append([snap('KXSYN-1', 60)]);
    await api.insertSnapshots([toRow(snap('KXSYN-2', 60))]);
    expect(await f.reconcile(api)).toEqual({ addedToDb: 1, appendedToFile: 1, bad: 0 });
    expect(lines).toEqual([]);
  });

  it('a snapshot written twice in the file is one row', async () => {
    const api = await makeStore();
    const f = new SnapshotFile({ dir: tmp.dir });
    await f.append([snap('KXSYN-1', 60), snap('KXSYN-1', 60)]);
    expect(await f.reconcile(api)).toEqual({ addedToDb: 1, appendedToFile: 0, bad: 0 });
    expect(await api.snapshotKeys()).toHaveLength(1);
  });
});

describe('SnapshotFile.reconcile against a store that records what it is given', () => {
  const stub = (keys: SnapshotKey[]) => {
    const inserted: SnapshotRow[] = [];
    const store: SnapshotStore = {
      snapshotKeys: async () => keys,
      snapshotRows: async () => [],
      insertSnapshots: async (rows) => {
        inserted.push(...rows);
        return rows.length;
      },
    };
    return { store, inserted };
  };

  it('gives the database only what it lacks, and one row for a snapshot that is twice in the file: the first', async () => {
    const f = new SnapshotFile({ dir: tmp.dir });
    const first = snap('KXSYN-1', 60, { takenTs: NOW - 100 });
    const second = snap('KXSYN-1', 60, { takenTs: NOW - 90 });
    const known = snap('KXSYN-2', 60);
    const other = snap('KXSYN-3', 60);
    await f.append([first, known, second, other]);
    const { store: fake, inserted } = stub([snapshotKey(known)]);
    await f.reconcile(fake);
    expect(inserted).toEqual([toRow(first), toRow(other)]);
  });
});
