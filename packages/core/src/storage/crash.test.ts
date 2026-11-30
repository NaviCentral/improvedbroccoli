/**
 * A process that is killed outright must leave `marketdata.db` intact. Windows ends apps that outlast a
 * session end (log off, restart, shutdown), and a crash does the same. SQLite in WAL mode is designed for this; the test
 * proves it on this build, for the way the store opens the file.
 *
 * A child process writes pairs of rows in transactions, in a loop, with the store's own settings. The parent kills it
 * mid-run (TerminateProcess on Windows: no chance to close anything), then opens the file with the real store.
 */
import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { useTempDir } from '../test-support/temp-dir';
import { MarketDataStore } from './store';

const tmp = useTempDir('improvedbroccoli-crash-');

// The same pragmas the store sets when it opens the file (store.ts), then a loop of two-row transactions.
const WRITER = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA busy_timeout = 5000');
const put = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
const filler = 'x'.repeat(4000);
for (let i = 1; ; i++) {
  db.exec('BEGIN IMMEDIATE');
  put.run('a' + i, filler);
  put.run('b' + i, filler);
  db.exec('COMMIT');
  if (i === 20) process.stdout.write('ready\\n');
}
`;

async function killWriterAfter(extraMs: number): Promise<void> {
  const child = spawn(process.execPath, ['-e', WRITER, path.join(tmp.dir, 'marketdata.db')], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.stdout.on('data', (d: Buffer) => d.toString().includes('ready') && resolve());
    child.once('exit', (code) => reject(new Error(`writer exited early (code ${code})`)));
  });
  await new Promise((r) => setTimeout(r, extraMs));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill(); // no signal handler can run: the process is simply ended
  await exited;
}

describe('a writer that is killed mid-run', () => {
  for (const extraMs of [0, 15, 60]) {
    it(`leaves a database that opens, passes its integrity check, and holds only whole transactions (killed ${extraMs} ms after 20 commits)`, async () => {
      (await MarketDataStore.open(tmp.dir, 'production')).close(); // creates the schema, as the app does
      await killWriterAfter(extraMs);
      // The write-ahead log is still beside the file: nothing closed the database.
      const files = await readdir(tmp.dir);
      expect(files.some((f) => f.endsWith('-wal'))).toBe(true);

      const store = await MarketDataStore.open(tmp.dir, 'production'); // recovers from the log
      try {
        expect(store.quickCheck()).toBe('ok');
        let committed = 0;
        for (let i = 1; i < 100_000; i++) {
          const a = store.getMeta('a' + i);
          const b = store.getMeta('b' + i);
          expect(a === null, `pair ${i}: a and b must both be present or both absent`).toBe(b === null);
          if (a === null) break;
          committed = i;
        }
        expect(committed).toBeGreaterThanOrEqual(20); // everything committed before the kill survived
        // Nothing beyond the first gap: a half-written transaction left no trace.
        expect(store.getMeta('a' + (committed + 1))).toBeNull();
        expect(store.getMeta('b' + (committed + 1))).toBeNull();
        // And the database is usable afterwards.
        store.setMeta('after', 'ok');
        expect(store.getMeta('after')).toBe('ok');
      } finally {
        store.close();
      }
    }, 30_000);
  }

  it('is not harmed by being killed twice in a row (a restart that is itself cut short)', async () => {
    (await MarketDataStore.open(tmp.dir, 'production')).close();
    await killWriterAfter(10);
    await killWriterAfter(10); // opens the half-recovered file, writes on, and is killed again
    const store = await MarketDataStore.open(tmp.dir, 'production');
    try {
      expect(store.quickCheck()).toBe('ok');
    } finally {
      store.close();
    }
  }, 30_000);
});

// The recorder's kind of writing: batches of trades into the real tables, with the recorder's current insert (seven columns,
// `ts_ms` included, as `putTrades` writes them), and the "still alive" mark of an open span.
const RECORDER_WRITER = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA busy_timeout = 5000');
db.exec("INSERT INTO spans (ticker, kind, start_ts, end_ts, last_seen_ts, end_reason) VALUES ('KX-CRASH', 'trades', 1000, NULL, 1000, NULL)");
const put = db.prepare('INSERT OR IGNORE INTO trades (ticker, trade_id, ts, ts_ms, yes_price, count, taker_side) VALUES (?, ?, ?, ?, ?, ?, ?)');
const alive = db.prepare("UPDATE spans SET last_seen_ts = ? WHERE ticker = 'KX-CRASH' AND end_ts IS NULL");
for (let batch = 1; ; batch++) {
  // As the recorder does it: the trades first, in their own transaction; the span's mark afterwards, in another.
  db.exec('BEGIN IMMEDIATE');
  for (let k = 0; k < 50; k++) put.run('KX-CRASH', 'b' + batch + '-' + k, 1000 + batch, (1000 + batch) * 1000 + k, 4000 + k, k + 1, 'yes');
  db.exec('COMMIT');
  alive.run(1000 + batch);
  if (batch === 20) process.stdout.write('ready\\n');
}
`;

describe('a recorder that is killed mid-batch', () => {
  for (const extraMs of [0, 20, 80]) {
    it(`leaves whole batches of trades only, a database that passes its check, and a span the next start closes as a crash, never claiming more than is stored (killed ${extraMs} ms after 20 batches)`, async () => {
      (await MarketDataStore.open(tmp.dir, 'production')).close();
      const child = spawn(process.execPath, ['-e', RECORDER_WRITER, path.join(tmp.dir, 'marketdata.db')], { stdio: ['ignore', 'pipe', 'inherit'] });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.stdout.on('data', (d: Buffer) => d.toString().includes('ready') && resolve());
        child.once('exit', (code) => reject(new Error(`writer exited early (code ${code})`)));
      });
      await new Promise((r) => setTimeout(r, extraMs));
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill();
      await exited;

      const store = await MarketDataStore.open(tmp.dir, 'production'); // recovers from the log
      try {
        expect(store.quickCheck()).toBe('ok');
        const trades = store.getTrades('KX-CRASH', 0, 2e9, 100_000);
        expect(trades.length % 50, 'only whole batches of 50 survive').toBe(0);
        expect(trades.every((t) => t.tsMs !== null && Math.floor(t.tsMs / 1000) === t.ts), 'each row kept its milliseconds').toBe(true);
        expect(trades.length).toBeGreaterThanOrEqual(20 * 50);
        // The span was left open. Its mark is written AFTER the trades it vouches for, so it never claims more than is stored
        // (a kill between the two leaves it one batch behind the trades, never ahead of them).
        const [open] = store.getSpans('KX-CRASH', 0, 2e9);
        expect(open).toMatchObject({ endTs: null, endReason: null });
        expect(open!.lastSeenTs).toBeLessThanOrEqual(Math.max(...trades.map((t) => t.ts)));
        expect(open!.lastSeenTs).toBeGreaterThanOrEqual(1020 - 1);
        // The next start closes it where it was last seen alive.
        expect(store.closeDanglingSpans()).toBe(1);
        expect(store.getSpans('KX-CRASH', 0, 2e9)[0]).toMatchObject({ endTs: open!.lastSeenTs, endReason: 'crash' });
        // And recording can go on in the same file.
        expect(store.putTrades([{ ticker: 'KX-CRASH', tradeId: 'after', ts: 9999, tsMs: null, yesPrice: 4000, count: 1, takerSide: null }])).toBe(1);
      } finally {
        store.close();
      }
    }, 30_000);
  }
});
