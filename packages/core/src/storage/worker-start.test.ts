/**
 * What the storage worker does at start, run as it runs in the worker: a good start posts a ready
 * message with no path in it, a failed one posts a fatal message without the data folder's path.
 */
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { DATA_DIR_PLACEHOLDER, type PortLike } from './rpc';
import { MARKETDATA_MIGRATIONS, type MarketDataStore } from './store';
import { startStorageWorker } from './worker-start';
import { useTempDir } from '../test-support/temp-dir';

const stores: MarketDataStore[] = [];
const tmp = useTempDir('improvedbroccoli-start-', { realpath: true });
afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
});

function fakePort(): { port: PortLike; posts: unknown[] } {
  const posts: unknown[] = [];
  return { posts, port: { postMessage: (m) => posts.push(m), on: () => undefined } };
}

/** The text of everything posted, lower-cased, for a search for a path in any spelling the test cares about. */
const text = (posts: unknown[]): string => JSON.stringify(posts).toLowerCase();
/** A path as it appears inside that text (JSON writes a backslash doubled), lower-cased. */
const inJson = (s: string): string => JSON.stringify(s).slice(1, -1).toLowerCase();

describe("the storage worker's start", () => {
  it('opens and migrates the store and posts a ready message that names no path', async () => {
    const { port, posts } = fakePort();
    const data = tmp.file('data');
    const store = await startStorageWorker(port, data, 'writer', 'production');
    expect(store).toBeDefined();
    stores.push(store!);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ type: 'ready', schemaVersion: MARKETDATA_MIGRATIONS.length, migration: { from: 0, to: MARKETDATA_MIGRATIONS.length } });
    const out = text(posts);
    expect(out).not.toContain(tmp.dir.toLowerCase());
    expect(out).not.toContain(inJson(tmp.dir));
    expect(out).not.toContain(inJson(homedir()));
  });

  it('opens a reader read-only once the writer has made the file, with no migration to report', async () => {
    const data = tmp.file('data');
    const writer = await startStorageWorker(fakePort().port, data, 'writer', 'production');
    stores.push(writer!);
    const { port, posts } = fakePort();
    const reader = await startStorageWorker(port, data, 'reader', 'production');
    expect(reader).toBeDefined();
    stores.push(reader!);
    expect(posts).toEqual([{ type: 'ready', schemaVersion: MARKETDATA_MIGRATIONS.length }]);
  });

  it("posts a fatal message without the data folder's path when the folder can't be used (it is a file)", async () => {
    const file = tmp.file('not-a-folder');
    await writeFile(file, 'x');
    const data = file;
    const { port, posts } = fakePort();
    expect(await startStorageWorker(port, data, 'writer', 'production')).toBeUndefined();
    expect(posts).toHaveLength(1);
    const msg = posts[0] as { type: string; error: string };
    expect(msg.type).toBe('fatal');
    expect(msg.error).toContain(DATA_DIR_PLACEHOLDER); // the failure did name the folder, and it was replaced
    for (const spelling of [data, data.split(path.sep).join('/'), path.basename(tmp.dir)]) expect(text(posts)).not.toContain(inJson(spelling));
  });

  it('posts a fatal message when a reader finds no file, and when no data folder was given', async () => {
    const reader = fakePort();
    expect(await startStorageWorker(reader.port, tmp.file('nothing-here'), 'reader', 'production')).toBeUndefined();
    expect(reader.posts).toMatchObject([{ type: 'fatal' }]);
    expect(text(reader.posts)).not.toContain(inJson(path.basename(tmp.dir)));
    for (const none of [undefined, '', 42]) {
      const { port, posts } = fakePort();
      expect(await startStorageWorker(port, none, 'writer', 'production')).toBeUndefined();
      expect(posts).toEqual([{ type: 'fatal', error: 'no data directory given' }]);
    }
  });
});

describe("the storage worker's environment", () => {
  it('opens the store for the environment it is given', async () => {
    const store = await startStorageWorker(fakePort().port, tmp.file('prod'), 'writer', 'production');
    expect(store).toBeDefined();
    stores.push(store!);
    expect(store!.getMeta('environment')).toBe('production');
  });

  it('refuses, as writer and as reader, a file recorded for demo, and says so in the fatal message', async () => {
    const data = tmp.file('demo-file');
    const writer = await startStorageWorker(fakePort().port, data, 'writer', 'production');
    expect(writer).toBeDefined();
    writer!.close();
    const raw = new DatabaseSync(path.join(data, 'marketdata.db'));
    raw.exec("UPDATE meta SET value = 'demo' WHERE key = 'environment'");
    raw.close();
    for (const role of ['reader', 'writer'] as const) {
      const { port, posts } = fakePort();
      expect(await startStorageWorker(port, data, role, 'production'), role).toBeUndefined();
      expect(posts, role).toEqual([{ type: 'fatal', error: 'this market-data file is for demo, not production: each environment keeps its own data folder' }]);
    }
  });

  it('refuses a start with no environment or an unknown one, says why, and makes no folder', async () => {
    for (const env of [undefined, 'staging', 'demo']) {
      const { port, posts } = fakePort();
      const data = tmp.file(`data-${String(env)}`);
      expect(await startStorageWorker(port, data, 'writer', env)).toBeUndefined();
      expect(posts).toEqual([{ type: 'fatal', error: 'no data environment given (production)' }]);
      expect(existsSync(data)).toBe(false);
    }
  });
});
