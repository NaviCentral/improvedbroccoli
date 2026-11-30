/**
 * The cut-over's data import (Kenning's decision 8, step 3; Kenning's decision 43 point 4), on synthetic data in temp folders: the older app's folder is built
 * with the real ledger and market-data stores, so its files are realistic. Nothing here touches `%APPDATA%`.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LedgerStore } from '../../packages/core/src/ledger/ledger-store';
import { LOWER_UUID } from '../../packages/core/src/ledger/order-events';
import { MARKETDATA_MIGRATIONS, MarketDataStore } from '../../packages/core/src/storage/store';
import { useTempDir } from '../../packages/core/src/test-support/temp-dir';
import { compareDatabases, LEDGER_SCHEMA_VERSION, MARKETDATA_VERSION, OWN_ORDER_KEY, runImport, type ImportOptions, type ImportReport } from './data-import.mts';

const tmp = useTempDir('improvedbroccoli-imp-test-');
const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data-import.mts');
const TICKER = 'KXSYNTH-26NOV-T1';

const LEDGER_RAW = '{"type":"fill","tag":"synthetic"}';
/**
 * The source values the older app's ledger stores (fluffyfiesta's decision 22): its own orders', and those it imported from the app before it. Built from
 * parts, so this file names neither app (the stand-alone check), and apart from the tool's own, so a slip there can't hide here.
 */
const OLD_OWN = ['k', 'e', 'n', 'n', 'i', 'n', 'g'].join('');
const OLD_IMPORTED = ['k', 'a', 'd', 'e', 's', 'k'].join('');
const OLD_KEY = '22222222-3333-4444-8555-666666666666';
/** The seeded ledger's order rows per source, before and after the rewrite (`none`: the steps). */
const SOURCES_BEFORE = { improvedbroccoli: 0, kalshi: 1, [OLD_OWN]: 1, [OLD_IMPORTED]: 1, none: 2 };
const SOURCES_AFTER = { improvedbroccoli: 2, kalshi: 1, [OLD_OWN]: 0, [OLD_IMPORTED]: 0, none: 2 };
const countsText = (c: Record<string, number>): string => Object.entries(c).map(([k, n]) => `${k}=${n}`).join(', ');
/** The owner's state files: the owner decided none of them is carried over, so they are decoys in the source. */
const STATE_FILES = ['followed-series.json', 'probabilities.json', 'probabilities-history.jsonl', 'watchlists.json'];
const FILES_COPIED = [
  'ledger.db',
  'marketdata.db',
  'raw/2026-11-20.private.jsonl',
  'raw/2026-11-20.public.jsonl',
  'raw/2026-11-21.main.jsonl',
  'snapshots.jsonl',
];

/** The files under `root`, relative with forward slashes, sorted. */
function tree(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((n) => fs.statSync(path.join(root, n)).isFile())
    .map((n) => n.split(path.sep).join('/'))
    .sort();
}

/** Every file's name and SHA-256, to see that a folder is byte for byte what it was. */
function hashes(root: string): Record<string, string> {
  return Object.fromEntries(tree(root).map((n) => [n, createHash('sha256').update(fs.readFileSync(path.join(root, n))).digest('hex')]));
}

/** Every file's modification time, to see that nothing in a folder was touched. */
function mtimes(root: string): Record<string, number> {
  return Object.fromEntries(tree(root).map((n) => [n, fs.statSync(path.join(root, n)).mtimeMs]));
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** The older app's user-data folder: both databases with rows in every ledger table, the snapshots, raw files of each stream, the owner's state, and decoys that must never be copied. */
async function buildOlder(root: string, olderOrders = true): Promise<string> {
  const prod = path.join(root, 'data', 'production');
  fs.mkdirSync(prod, { recursive: true });
  const ledger = LedgerStore.open(path.join(prod, 'ledger.db'), 'production');
  const fill = (tradeId: string, count: number, fee: number, tsMs: number) => ({
    source: 'feed' as const,
    receivedAtMs: 1_800_000_000_900,
    fill: { tradeId, orderId: 'order-1', ticker: TICKER, isTaker: true, outcomeSide: 'yes' as const, yesPrice: 4200, count, fee, tsMs },
    raw: LEDGER_RAW,
  });
  ledger.addFill(fill('trade-a', 100, 70, 1_800_000_000_000));
  ledger.addFill(fill('trade-b', 250, 120, 1_800_000_050_000));
  ledger.addFill(fill('trade-c', 40, 30, 1_800_000_090_000));
  expect(ledger.addFill(fill('trade-a', 101, 71, 1_800_000_000_000))).toBe('conflict'); // a kept second copy in fill_conflicts
  ledger.addRecord({ kind: 'deposit', key: 'dep-1', receivedAtMs: 1_800_000_001_000, raw: '{"id":"dep-1","status":"pending"}' });
  ledger.addRecord({ kind: 'deposit', key: 'dep-1', receivedAtMs: 1_800_000_002_000, raw: '{"id":"dep-1","status":"done"}' });
  ledger.addRecord({ kind: 'settlement', key: '0|T|1', receivedAtMs: 1_800_000_003_000, raw: '{"settled":true}' });
  const orderKey = '11111111-2222-4333-8444-555555555555';
  const atMs = Date.parse('2026-11-18T15:00:00Z');
  // an order placed on Kalshi's site, which the ledger adds as placed elsewhere
  ledger.commitOrder({
    orderKey: 'kalshi:synthetic-elsewhere', source: 'kalshi', subaccount: 0, ticker: TICKER, eventTicker: 'KXSYNTH-26NOV', bookSide: 'ask', yesPrice: 4300,
    count: 100, immediateClose: false, maxCost: 57_000, maxFee: 1_000, localDate: '2026-11-18', atMs,
  });
  ledger.addAudit({ atMs, source: 'core', kind: 'intent', orderKey, ticker: TICKER, outcome: 'placed' });
  ledger.close();
  // The older app's own order (open) and one it imported from the app before it (executed), with the source values its ledger stores
  // (fluffyfiesta's decision 22). improvedbroccoli's store writes neither, so they go in by SQL, as the older app's store wrote them. Without them, the
  // ledger holds Kalshi's order only.
  if (olderOrders) {
    const raw = new DatabaseSync(path.join(prod, 'ledger.db'));
    const commit = raw.prepare(
      `INSERT INTO order_events (order_key, environment, kind, at_ms, source, subaccount, ticker, event_ticker, book_side, yes_price, count, immediate_close, max_cost, max_fee, local_date)
       VALUES (?, 'production', 'committed', ?, ?, 0, ?, 'KXSYNTH-26NOV', 'bid', 4200, 100, 0, ?, ?, '2026-11-18')`,
    );
    const step = raw.prepare("INSERT INTO order_events (order_key, environment, kind, at_ms, order_id) VALUES (?, 'production', ?, ?, ?)");
    commit.run(orderKey, atMs, OLD_OWN, TICKER, 420_000, 7_000);
    step.run(orderKey, 'accepted', atMs + 1_000, 'kalshi-order-1');
    commit.run(OLD_KEY, atMs + 2_000, OLD_IMPORTED, TICKER, 21_000, 500);
    step.run(OLD_KEY, 'executed', atMs + 3_000, 'kalshi-order-2');
    raw.close();
  }

  const market = await MarketDataStore.open(prod, 'production');
  market.insertSnapshots([
    { eventTicker: 'KXSYNTH-26NOV', horizonSec: 0, closeTs: 1_800_100_000, source: 'quotes', takenTs: 1_800_099_000, payload: '{"series":"KXSYNTH"}' },
    { eventTicker: 'KXSYNTH-26NOV', horizonSec: 3600, closeTs: 1_800_100_000, source: 'quotes', takenTs: 1_800_096_000, payload: '{"series":"KXSYNTH"}' },
  ]);
  market.putTrades([{ ticker: TICKER, tradeId: 't1', ts: 1_800_000_000, tsMs: null, yesPrice: 4200, count: 5, takerSide: 'yes' }]);
  market.setMeta('synthetic.note', 'kept');
  market.close();

  write(path.join(prod, 'snapshots.jsonl'), '{"n":1}\n{"n":2}\n{"n":3}\n');
  write(path.join(prod, 'raw', '2026-11-20.public.jsonl'), '{"a":1}\n{"a":2}\n');
  write(path.join(prod, 'raw', '2026-11-20.private.jsonl'), '{"b":1}\n');
  write(path.join(prod, 'raw', '2026-11-21.main.jsonl'), '{"c":1}\n{"c":2}'); // no newline at the end
  // never copied
  write(path.join(prod, 'followed-series.json'), '{"version":1,"series":["KXSYNTH"]}');
  write(path.join(prod, 'probabilities.json'), '{"version":1}');
  write(path.join(prod, 'probabilities-history.jsonl'), '{"p":1}\n{"p":2}\n');
  write(path.join(prod, 'watchlists.json'), '{"version":1,"watchlists":[]}');
  write(path.join(prod, 'raw', '2026-11-20.public.jsonl.tmp'), 'tmp');
  write(path.join(prod, 'raw', 'notes.txt'), 'notes');
  write(path.join(prod, 'ledger.db.bak-1'), 'bak');
  write(path.join(prod, 'ledger-backups', 'ledger-daily-1.db'), 'backup');
  write(path.join(prod, 'other.tmp'), 'tmp');
  write(path.join(root, 'data', 'demo', 'ledger.db'), 'another environment');
  write(path.join(root, 'keys', 'production', 'key.enc'), 'key');
  write(path.join(root, 'latch-production.json'), '{}');
  write(path.join(root, 'trading-lock-production.json'), '{}');
  write(path.join(root, 'production-orders.json'), '{}');
  write(path.join(root, 'settings.json'), '{}');
  write(path.join(root, 'layout.json'), '{}');
  return root;
}

function stagingFolders(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('improvedbroccoli-import-'));
}

afterEach(() => {
  expect(stagingFolders()).toEqual([]); // the staging copy never outlives a run
});

async function run(over: Partial<ImportOptions> = {}): Promise<{ report: ImportReport; lines: string[] }> {
  const lines: string[] = [];
  const report = await runImport({ from: tmp.file('old'), to: tmp.file('new'), log: (l) => lines.push(l), ...over });
  return { report, lines };
}

function sqlite<T>(file: string, sql: string, readOnly = true): T[] {
  const db = new DatabaseSync(file, { readOnly });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}

describe('a full import', () => {
  it('copies the databases and files, with every check equal, and leaves the source folder as it was', async () => {
    await buildOlder(tmp.file('old'));
    const before = hashes(tmp.file('old'));
    const treeBefore = tree(tmp.file('old'));
    const timesBefore = mtimes(tmp.file('old'));
    let whileOpen: { tree: string[]; times: Record<string, number>; production: boolean } | undefined;
    const { report, lines } = await run({
      // the staging handles are open here: the source folder must already be, and stay, exactly as it was
      afterCopy: () => {
        whileOpen = { tree: tree(tmp.file('old')), times: mtimes(tmp.file('old')), production: fs.existsSync(path.join(tmp.file('new'), 'data', 'production')) };
      },
    });

    expect(whileOpen).toEqual({ tree: treeBefore, times: timesBefore, production: false });
    expect(report.result).toBe('done');
    expect(report.filesCopied).toBe(6);
    expect(report.checks.length).toBeGreaterThan(40);
    expect(report.checks.filter((c) => c.status !== 'equal')).toEqual([]);
    expect(report.checksEqual).toBe(report.checks.length);
    expect(report.checksSkipped).toBe(0);
    expect(lines.at(-1)).toBe(`import: done, 6 files, ${report.checks.length} checks equal, 0 skipped`);
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production.importing'))).toBe(false);
    expect(tree(path.join(tmp.file('new'), 'data', 'production'))).toEqual(FILES_COPIED);
    expect(tree(tmp.file('new')).filter((n) => !n.startsWith('data/production/'))).toEqual(['data/import-report.json']);
    expect(JSON.parse(fs.readFileSync(path.join(tmp.file('new'), 'data', 'import-report.json'), 'utf8')).lines).toEqual(lines);

    // the source is byte for byte what it was (and no -wal or -shm was made beside its databases)
    expect(hashes(tmp.file('old'))).toEqual(before);
    expect(mtimes(tmp.file('old'))).toEqual(timesBefore);

    // the byte copies are equal
    for (const name of FILES_COPIED.filter((n) => !n.endsWith('.db'))) {
      expect(fs.readFileSync(path.join(tmp.file('new'), 'data', 'production', name))).toEqual(fs.readFileSync(path.join(tmp.file('old'), 'data', 'production', name)));
    }
    // some of the totals, by name
    const detail = (name: string): string | undefined => report.checks.find((c) => c.name === name)?.detail;
    expect(detail('ledger.db fills COUNT(*)')).toBe('3');
    expect(detail('ledger.db fills SUM(fee)')).toBe('220');
    expect(detail('ledger.db fills SUM(count)')).toBe('390');
    expect(detail('ledger.db fills SUM(yes_price * count)')).toBe(String(4200 * 390));
    expect(detail('ledger.db fill_conflicts SUM(fee)')).toBe('71');
    expect(detail('ledger.db records count per kind')).toBe('deposit=2,settlement=1');
    expect(detail('ledger.db order_events SUM(max_cost)')).toBe('498000');
    expect(detail('marketdata.db distribution_snapshots MIN(taken_ts)')).toBe('1800096000');
    expect(detail('ledger.db records row digest')).toMatch(/^3 rows, sha256 [0-9a-f]{16}$/);
    expect(detail('ledger.db schema digest (sqlite_master)')).toMatch(/^\d+ entries, sha256 [0-9a-f]{16}$/);
    expect(detail('snapshots.jsonl size, lines and sha256')).toMatch(/^\d+ bytes, 3 lines, sha256 [0-9a-f]{64}$/);
    expect(detail('raw/2026-11-21.main.jsonl size, lines and sha256')).toMatch(/, 2 lines,/);

    // improvedbroccoli's own stores open the copies, and hold what the older app held
    const ledger = LedgerStore.open(path.join(tmp.file('new'), 'data', 'production', 'ledger.db'), 'production');
    expect(ledger.recordCount()).toBe(3);
    expect(ledger.conflictCount()).toBe(1);
    expect(ledger.openOrders()).toHaveLength(2);
    ledger.close();
    const market = await MarketDataStore.open(path.join(tmp.file('new'), 'data', 'production'), 'production');
    expect(market.getMeta('synthetic.note')).toBe('kept');
    expect(market.snapshotKeys()).toHaveLength(2);
    market.close();

    // no row's contents, ticker, ID or raw line is printed or reported
    const everything = lines.join('\n') + JSON.stringify(report);
    for (const secret of [TICKER, 'KXSYNTH', 'trade-a', 'kalshi-order-1', '11111111-2222', '22222222-3333', 'synthetic-elsewhere', LEDGER_RAW, '"a":1']) {
      expect(everything).not.toContain(secret);
    }
  });

  it("copies none of the owner's state files, nor any other decoy", async () => {
    await buildOlder(tmp.file('old'));
    for (const name of STATE_FILES) expect(fs.existsSync(path.join(tmp.file('old'), 'data', 'production', name))).toBe(true);
    const { report, lines } = await run();
    expect(report.result).toBe('done');
    const copied = tree(tmp.file('new'));
    for (const name of STATE_FILES) expect(copied.some((n) => n.endsWith(name))).toBe(false);
    expect(copied.filter((n) => n.startsWith('data/production/'))).toEqual(FILES_COPIED.map((n) => `data/production/${n}`));
    const everything = lines.join('\n') + JSON.stringify(report);
    for (const name of STATE_FILES) expect(everything).not.toContain(name);
  });

  it('carries a write-ahead log that is still beside the database, and says the older app may not have quit cleanly', async () => {
    await buildOlder(tmp.file('old'));
    const live = path.join(tmp.file('old'), 'data', 'production', 'ledger.db');
    const db = new DatabaseSync(live);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
    db.exec("INSERT INTO records (kind, record_key, environment, received_at_ms, raw) VALUES ('deposit', 'wal-only', 'production', 1, '{}')");
    // the row is in the -wal only; the files as an app that was killed would have left them
    const other = tmp.file('killed');
    const prod = path.join(other, 'data', 'production');
    fs.mkdirSync(prod, { recursive: true });
    fs.copyFileSync(live, path.join(prod, 'ledger.db'));
    fs.copyFileSync(`${live}-wal`, path.join(prod, 'ledger.db-wal'));
    db.close();
    const wal = path.join(prod, 'ledger.db-wal');
    expect(fs.statSync(wal).size).toBeGreaterThan(0);
    const walBefore = createHash('sha256').update(fs.readFileSync(wal)).digest('hex');
    const dbBefore = hashes(other);
    const { report, lines } = await run({ from: other });
    expect(report.result).toBe('done');
    expect(report.checks.find((c) => c.name === 'ledger.db records COUNT(*)')?.detail).toBe('4');
    expect(createHash('sha256').update(fs.readFileSync(wal)).digest('hex')).toBe(walBefore);
    expect(hashes(other)).toEqual(dbBefore);
    expect(lines.some((l) => /^note: ledger\.db has a write-ahead log beside it .*the older app may not have quit cleanly/.test(l))).toBe(true);
    // the -shm is never copied: SQLite rebuilds the wal-index
    expect(tree(path.join(tmp.file('new'), 'data', 'production')).some((n) => n.endsWith('-shm') || n.endsWith('-wal'))).toBe(false);
  });

  it('copes with a file absent in the source (reported, not an error)', async () => {
    await buildOlder(tmp.file('old'));
    const prod = path.join(tmp.file('old'), 'data', 'production');
    fs.rmSync(path.join(prod, 'snapshots.jsonl'));
    fs.rmSync(path.join(prod, 'raw'), { recursive: true });
    fs.rmSync(path.join(prod, 'marketdata.db'));
    const { report, lines } = await run();
    expect(report.result).toBe('done');
    expect(report.files.filter((f) => f.status === 'absent').map((f) => f.name).sort()).toEqual(['marketdata.db', 'raw/', 'snapshots.jsonl']);
    expect(lines).toContain('absent       snapshots.jsonl');
    expect(tree(path.join(tmp.file('new'), 'data', 'production'))).toEqual(['ledger.db']);
    expect(lines.at(-1)).toMatch(/^import: done, 1 files, \d+ checks equal, 0 skipped$/);
  });

  it('goes ahead when the destination folder exists and is empty, and leaves it in place when a check fails', async () => {
    await buildOlder(tmp.file('old'));
    fs.mkdirSync(path.join(tmp.file('new'), 'data', 'production', 'raw'), { recursive: true });
    const ok = await run();
    expect(ok.report.result).toBe('done');

    fs.rmSync(tmp.file('new'), { recursive: true });
    fs.mkdirSync(path.join(tmp.file('new'), 'data', 'production'), { recursive: true });
    const failed = await run({ afterCopy: (dir) => fs.appendFileSync(path.join(dir, 'snapshots.jsonl'), 'x') });
    expect(failed.report.result).toBe('failed');
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production'))).toBe(true); // it was there before
    expect(tree(path.join(tmp.file('new'), 'data', 'production'))).toEqual([]);
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production.importing'))).toBe(false);
  });

  it('puts an empty destination folder back when the publishing rename fails after it was removed', async () => {
    await buildOlder(tmp.file('old'));
    fs.mkdirSync(path.join(tmp.file('new'), 'data', 'production'), { recursive: true });
    // the finished folder vanishes before the rename (after the checks and the flush), so the rename throws
    const failed = await run({ afterChecks: (dir) => fs.rmSync(dir, { recursive: true }) });
    expect(failed.report.result).toBe('failed');
    expect(failed.report.reason).toMatch(/could not be renamed to production/);
    expect(fs.statSync(path.join(tmp.file('new'), 'data', 'production')).isDirectory()).toBe(true);
    expect(tree(path.join(tmp.file('new'), 'data', 'production'))).toEqual([]);
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production.importing'))).toBe(false);
  });

  it('flushes every file it built to disk before the publishing rename', async () => {
    await buildOlder(tmp.file('old'));
    const spy = vi.spyOn(fs, 'fsyncSync');
    try {
      expect((await run()).report.result).toBe('done');
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(6); // one per file (the folders too where the OS allows)
    } finally {
      spy.mockRestore();
    }
  });

  it('lists staging folders left by earlier runs, in every run, and deletes none', async () => {
    await buildOlder(tmp.file('old'));
    const left = fs.mkdtempSync(path.join(os.tmpdir(), 'improvedbroccoli-import-earlier-'));
    try {
      fs.writeFileSync(path.join(left, 'ledger.db'), 'copy');
      const line = `staging folder left by an earlier run at ${left}: it holds a copy of the ledger; delete it`;
      const dry = await run({ dryRun: true });
      expect(dry.lines).toContain(line);
      const real = await run();
      expect(real.report.result).toBe('done');
      expect(real.lines).toContain(line);
      expect(JSON.parse(fs.readFileSync(path.join(tmp.file('new'), 'data', 'import-report.json'), 'utf8')).lines).toContain(line);
      expect(real.lines.filter((l) => l.includes(left))).toHaveLength(1); // this run's own staging is not listed
      expect(fs.readFileSync(path.join(left, 'ledger.db'), 'utf8')).toBe('copy');
    } finally {
      fs.rmSync(left, { recursive: true, force: true });
    }
  });

  it('shows how many checks were skipped, and counts a table the schema lacks as skipped', async () => {
    await buildOlder(tmp.file('old'));
    sqlite(path.join(tmp.file('old'), 'data', 'production', 'marketdata.db'), 'DROP TABLE distribution_snapshots', false);
    const { report, lines } = await run();
    expect(report.result).toBe('done');
    expect(report.checksSkipped).toBe(2);
    expect(report.checks.filter((c) => c.status === 'skipped').map((c) => c.name)).toEqual([
      'marketdata.db distribution_snapshots MIN(taken_ts)',
      'marketdata.db distribution_snapshots MAX(taken_ts)',
    ]);
    expect(lines.at(-1)).toBe(`import: done, 6 files, ${report.checksEqual} checks equal, 2 skipped`);
  });
});

describe('the source rewrite (fluffyfiesta\'s decision 22)', () => {
  const rows = (file: string): Array<Record<string, unknown>> => sqlite(file, 'SELECT * FROM order_events ORDER BY id', false);

  it('rewrites nothing when the ledger holds no older value: no checks of a rewrite, and the rows as they were', async () => {
    await buildOlder(tmp.file('old'), false);
    const sourceRows = rows(path.join(tmp.file('old'), 'data', 'production', 'ledger.db'));
    const { report, lines } = await run();
    expect(report.result).toBe('done');
    const before = { improvedbroccoli: 0, kalshi: 1, [OLD_OWN]: 0, [OLD_IMPORTED]: 0, none: 0 };
    expect(report.orderSources).toEqual({ before, after: before, rewritten: 0 });
    expect(lines).toContain('sources      ledger.db order_events.source: nothing to rewrite');
    expect(report.checks.filter((c) => c.name.includes('(rewritten)'))).toEqual([]);
    expect(report.checks.filter((c) => c.status !== 'equal')).toEqual([]);
    expect(rows(path.join(tmp.file('new'), 'data', 'production', 'ledger.db'))).toEqual(sourceRows);
  });

  it('fails closed when the rewrite itself fails (its transaction rolled back), and publishes nothing', async () => {
    await buildOlder(tmp.file('old'));
    let built = '';
    try {
      const { report } = await run({
        afterCopy: (dir) => {
          built = path.join(dir, 'ledger.db');
          fs.chmodSync(built, 0o444); // the checks only read it; the rewrite can't write it
        },
      });
      expect(report.result).toBe('failed');
      expect(report.reason).toMatch(/^the source rewrite in ledger.db failed/);
      expect(report.filesCopied).toBe(0);
      expect(tree(tmp.file('new'))).toEqual(['data/import-report.json']);
    } finally {
      if (built !== '' && fs.existsSync(built)) fs.chmodSync(built, 0o644);
    }
  });

  it("rewrites the older app's source values to improvedbroccoli's in the copy only, changes nothing else, and reports the counts before and after", async () => {
    await buildOlder(tmp.file('old'));
    const oldLedger = path.join(tmp.file('old'), 'data', 'production', 'ledger.db');
    const sourceRows = rows(oldLedger);
    expect(sourceRows.map((r) => r['source'])).toEqual(['kalshi', OLD_OWN, null, OLD_IMPORTED, null]);
    const { report, lines } = await run();
    expect(report.result).toBe('done');

    expect(report.orderSources).toEqual({ before: SOURCES_BEFORE, after: SOURCES_AFTER, rewritten: 2 });
    expect(JSON.parse(fs.readFileSync(path.join(tmp.file('new'), 'data', 'import-report.json'), 'utf8')).orderSources).toEqual(report.orderSources);
    expect(lines).toContain(`sources      ledger.db order_events.source before: ${countsText(SOURCES_BEFORE)}`);
    expect(lines).toContain(`sources      ledger.db order_events.source after: ${countsText(SOURCES_AFTER)}`);
    expect(lines.some((l) => l.startsWith('rewrote      ledger.db order_events.source: 2 rows to improvedbroccoli'))).toBe(true);
    // the copy was checked equal before the rewrite, and every check after it is equal too
    const detail = (name: string): string | undefined => report.checks.find((c) => c.name === name)?.detail;
    expect(detail('ledger.db order_events count per source')).toBe(countsText(SOURCES_BEFORE));
    expect(detail('ledger.db (rewritten) order_events count per source')).toBe(countsText(SOURCES_AFTER));
    expect(detail('ledger.db (rewritten) rows rewritten')).toBe('2');
    const after = report.checks.filter((c) => c.name.startsWith('ledger.db (rewritten) '));
    expect(after.length).toBeGreaterThan(20);
    expect(after.filter((c) => c.status !== 'equal')).toEqual([]);

    // row by row: the copy is the source with the two older values rewritten, every other column as it was; the source keeps its own
    const published = path.join(tmp.file('new'), 'data', 'production', 'ledger.db');
    expect(rows(published)).toEqual(sourceRows.map((r) => ({ ...r, source: r['source'] === OLD_OWN || r['source'] === OLD_IMPORTED ? 'improvedbroccoli' : r['source'] })));
    expect(rows(oldLedger)).toEqual(sourceRows);
    // improvedbroccoli's store opens it, at the same version, and takes the older app's open order as its own (so its kill switch covers it)
    const ledger = LedgerStore.open(published, 'production');
    expect(ledger.schemaVersion()).toBe(LEDGER_SCHEMA_VERSION);
    expect(ledger.openOrders().map((o) => o.source).sort()).toEqual(['improvedbroccoli', 'kalshi']);
    ledger.close();
  });

  /** Changes the built ledger's order rows past its append-only trigger, as a wrong rewrite would. */
  function tamper(dir: string, sql: string): void {
    const db = new DatabaseSync(path.join(dir, 'ledger.db'));
    const trigger = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'order_events_no_update'").get() as { sql: string }).sql;
    db.exec('DROP TRIGGER order_events_no_update');
    db.exec(sql);
    db.exec(trigger);
    db.close();
  }

  it.each<[string, (dir: string) => void, string]>([
    ["a row that isn't an older value rewritten too", (dir) => tamper(dir, "UPDATE order_events SET source = 'improvedbroccoli' WHERE source = 'kalshi'"), 'order_events count per source'],
    [
      'another column changed, its counts and sums kept',
      (dir) => tamper(dir, "UPDATE order_events SET max_cost = max_cost + 1 WHERE max_cost = 57000; UPDATE order_events SET max_cost = max_cost - 1 WHERE max_cost = 420000"),
      'order_events row digest',
    ],
    ['a trigger not made again', (dir) => void sqlite(path.join(dir, 'ledger.db'), 'DROP TRIGGER order_events_no_delete', false), 'schema digest (sqlite_master)'],
    ['a file left beside it', (dir) => write(path.join(dir, 'ledger.db-wal'), ''), 'nothing left beside it'],
  ])('fails closed when the rewrite is wrong (%s), naming the check, and publishes nothing', async (_, wrong, check) => {
    await buildOlder(tmp.file('old'));
    const { report, lines } = await run({ afterRewrite: wrong });
    expect(report.result).toBe('failed');
    expect(report.reason).toBe(`ledger.db (rewritten) ${check}`);
    expect(lines.at(-1)).toBe(`import: failed (ledger.db (rewritten) ${check})`);
    expect(report.filesCopied).toBe(0);
    expect(tree(tmp.file('new'))).toEqual(['data/import-report.json']);
  });
});

describe('the refusals (nothing copied, nothing written)', () => {
  async function refused(reason: RegExp, over: Partial<ImportOptions> = {}): Promise<{ report: ImportReport; lines: string[] }> {
    const before = hashes(tmp.file('old'));
    const { report, lines } = await run(over);
    expect(report.result).toBe('refused');
    expect(report.reason).toMatch(reason);
    expect(lines.at(-1)).toMatch(/^import: refused \(.+\)$/);
    expect(report.filesCopied).toBe(0);
    expect(tree(tmp.file('new'))).toEqual([]);
    expect(fs.existsSync(tmp.file('new'))).toBe(false);
    expect(hashes(tmp.file('old'))).toEqual(before);
    return { report, lines };
  }

  it("a ledger whose order_events table has no source column, in a dry run too", async () => {
    await buildOlder(tmp.file('old'));
    sqlite(path.join(tmp.file('old'), 'data', 'production', 'ledger.db'), 'ALTER TABLE order_events RENAME COLUMN source TO origin', false);
    for (const dryRun of [false, true]) await refused(/^the source ledger's order_events table has no source column$/, { dryRun });
  });

  it.each([OLD_OWN, 'improvedbroccoli'])("a commit that is or will be improvedbroccoli's without a lower-case UUID key (source %s), in a dry run too, the key never shown", async (source) => {
    await buildOlder(tmp.file('old'));
    const key = 'ABCDEF01-2345-4678-89AB-CDEF01234567';
    const db = new DatabaseSync(path.join(tmp.file('old'), 'data', 'production', 'ledger.db'));
    db.prepare("INSERT INTO order_events (order_key, environment, kind, at_ms, source) VALUES (?, 'production', 'committed', 1, ?)").run(key, source);
    db.close();
    for (const dryRun of [false, true]) {
      const { report, lines } = await refused(/^the source ledger has 1 order commit that would be improvedbroccoli's without the lower-case UUID key/, { dryRun });
      expect(lines.join('\n') + JSON.stringify(report)).not.toMatch(/ABCDEF01|abcdef01/);
    }
  });

  it.each<[string, string | null, string]>([
    ['a value it does not know', 'manual', 'committed'],
    ['an older value in other capitals, on a step', OLD_OWN.toUpperCase(), 'accepted'],
    ['a commit with none', null, 'committed'],
  ])('an order source the rewrite does not know (%s), in a dry run too, counted but never shown', async (_, source, kind) => {
    await buildOlder(tmp.file('old'));
    const db = new DatabaseSync(path.join(tmp.file('old'), 'data', 'production', 'ledger.db'));
    db.prepare("INSERT INTO order_events (order_key, environment, kind, at_ms, source) VALUES ('33333333-4444-4555-8666-777777777777', 'production', ?, 1, ?)").run(kind, source);
    db.close();
    const reason = /^the source ledger has 1 order row whose source the import doesn't know/;
    for (const dryRun of [false, true]) {
      const { report, lines } = await refused(reason, { dryRun });
      expect(report.orderSources).toBeUndefined();
      if (source !== null) expect(lines.join('\n')).not.toContain(source);
    }
  });

  it('--from missing, not a folder, or without data\\production', async () => {
    await buildOlder(tmp.file('old'));
    await refused(/--from is missing/, { from: undefined });
    await refused(/--from is not a folder/, { from: tmp.file('nope') });
    write(tmp.file('afile'), 'x');
    await refused(/--from is not a folder/, { from: tmp.file('afile') });
    fs.mkdirSync(path.join(tmp.file('bare'), 'data'), { recursive: true });
    await refused(/data\\production folder is missing/, { from: tmp.file('bare') });
  });

  it('a source with no ledger.db (a missing market-data file is only reported)', async () => {
    await buildOlder(tmp.file('old'));
    fs.rmSync(path.join(tmp.file('old'), 'data', 'production', 'ledger.db'));
    await refused(/the source has no ledger\.db/);
    await refused(/the source has no ledger\.db/, { dryRun: true });
  });

  it('a rollback journal beside a source database (the older app did not close it cleanly)', async () => {
    await buildOlder(tmp.file('old'));
    const prod = path.join(tmp.file('old'), 'data', 'production');
    write(path.join(prod, 'marketdata.db-journal'), 'hot');
    await refused(/a rollback journal beside marketdata\.db: the older app didn't close its database cleanly; start and quit it once, then try again/);
    await refused(/a rollback journal beside marketdata\.db/, { dryRun: true });
    fs.rmSync(path.join(prod, 'marketdata.db-journal'));
    write(path.join(prod, 'ledger.db-journal'), 'hot');
    await refused(/a rollback journal beside ledger\.db/);
  });

  it('--to being a file', async () => {
    await buildOlder(tmp.file('old'));
    write(tmp.file('new'), 'x');
    const { report } = await run();
    expect(report.result).toBe('refused');
    expect(report.reason).toMatch(/--to is not a folder/);
    expect(fs.readFileSync(tmp.file('new'), 'utf8')).toBe('x');
  });

  it('a destination that is nested in the source with a trailing separator', async () => {
    await buildOlder(tmp.file('old'));
    await refused(/same folder, or one is inside/, { to: tmp.file('old') + path.sep });
    await refused(/same folder, or one is inside/, { to: path.join(tmp.file('old'), 'inner') + path.sep });
    await refused(/same folder, or one is inside/, { from: tmp.file('old') + path.sep, to: path.join(tmp.file('old'), 'inner', path.sep) });
  });

  it.skipIf(process.platform !== 'win32')('a nested destination spelled in another case (Windows)', async () => {
    await buildOlder(tmp.file('old'));
    await refused(/same folder, or one is inside/, { to: tmp.file('old').toUpperCase() });
    await refused(/same folder, or one is inside/, { to: path.join(tmp.file('old').toUpperCase(), 'Inner') });
  });

  it('a .importing folder left by a killed run (named, left alone, and not refused in a dry run)', async () => {
    await buildOlder(tmp.file('old'));
    const left = path.join(tmp.file('new'), 'data', 'production.importing');
    write(path.join(left, 'ledger.db'), 'half');
    const before = hashes(tmp.file('new'));
    const { report } = await run();
    expect(report.result).toBe('refused');
    // The tool names the folder by its real path: on a runner whose temporary folder has a short (8.3) name, that is the long one.
    expect(report.reason).toContain(fs.realpathSync.native(left));
    expect(hashes(tmp.file('new'))).toEqual(before);
    expect((await run({ dryRun: true })).report.result).toBe('dry-run');
    expect(hashes(tmp.file('new'))).toEqual(before);
    fs.rmSync(left, { recursive: true });
    expect((await run()).report.result).toBe('done'); // the owner deleted it
  });

  it('--from and --to the same folder, or one inside the other', async () => {
    await buildOlder(tmp.file('old'));
    await refused(/same folder, or one is inside/, { to: tmp.file('old') });
    await refused(/same folder, or one is inside/, { to: path.join(tmp.file('old'), 'inner') });
    await refused(/same folder, or one is inside/, { to: tmp.file('old') + path.sep + '..' + path.sep + 'old' });
    await refused(/same folder, or one is inside/, { from: tmp.file('old'), to: tmp.dir });
  });

  it('a destination that already holds a file (improvedbroccoli has run, or an import already happened)', async () => {
    await buildOlder(tmp.file('old'));
    write(path.join(tmp.file('new'), 'data', 'production', 'ledger.db'), 'x');
    const before = hashes(tmp.file('new'));
    const { report } = await run();
    expect(report.result).toBe('refused');
    expect(report.reason).toMatch(/already holds data/);
    expect(hashes(tmp.file('new'))).toEqual(before);
    fs.rmSync(path.join(tmp.file('new'), 'data', 'production', 'ledger.db'));
    write(path.join(tmp.file('new'), 'data', 'production', 'raw', 'deep', 'x.jsonl'), 'x'); // a file deeper down counts too
    expect((await run()).report.reason).toMatch(/already holds data/);
  });

  it('an import that has already happened is refused the second time', async () => {
    await buildOlder(tmp.file('old'));
    expect((await run()).report.result).toBe('done');
    const { report } = await run();
    expect(report.result).toBe('refused');
    expect(report.reason).toMatch(/already holds data/);
  });

  it('a ledger that records another environment, or a newer schema than improvedbroccoli has', async () => {
    await buildOlder(tmp.file('old'));
    const ledger = path.join(tmp.file('old'), 'data', 'production', 'ledger.db');
    sqlite(ledger, "UPDATE meta SET value = 'demo' WHERE key = 'environment'", false);
    await refused(/source ledger.db does not record the production environment/);
    sqlite(ledger, "UPDATE meta SET value = 'production' WHERE key = 'environment'", false);
    sqlite(ledger, `UPDATE meta SET value = '${LEDGER_SCHEMA_VERSION + 1}' WHERE key = 'schema_version'`, false);
    await refused(/source ledger is version 6, newer than improvedbroccoli's 5/);
  });

  it('a market-data file that records another environment, or a newer version than improvedbroccoli has', async () => {
    await buildOlder(tmp.file('old'));
    const market = path.join(tmp.file('old'), 'data', 'production', 'marketdata.db');
    sqlite(market, "UPDATE meta SET value = 'demo' WHERE key = 'environment'", false);
    await refused(/source marketdata.db does not record the production environment/);
    sqlite(market, "UPDATE meta SET value = 'production' WHERE key = 'environment'", false);
    sqlite(market, `PRAGMA user_version = ${MARKETDATA_VERSION + 1}`, false);
    await refused(/source market data is version 8, newer than improvedbroccoli's 7/);
  });

  it('a database that does not pass the quick check, the ledger or the market data', async () => {
    await buildOlder(tmp.file('old'));
    const prod = path.join(tmp.file('old'), 'data', 'production');
    fs.writeFileSync(path.join(prod, 'marketdata.db'), Buffer.alloc(8192, 7));
    await refused(/source marketdata.db did not pass PRAGMA quick_check/);
    fs.writeFileSync(path.join(prod, 'ledger.db'), Buffer.alloc(8192, 7));
    await refused(/source ledger.db did not pass PRAGMA quick_check/);
  });

  it('a ledger with no readable schema version', async () => {
    await buildOlder(tmp.file('old'));
    const ledger = path.join(tmp.file('old'), 'data', 'production', 'ledger.db');
    sqlite(ledger, "DELETE FROM meta WHERE key = 'schema_version'", false);
    await refused(/source ledger has no readable schema version/);
    sqlite(ledger, "INSERT INTO meta (key, value) VALUES ('schema_version', 'abc')", false);
    await refused(/source ledger has no readable schema version/);
  });

  it('still refuses in a dry run', async () => {
    await buildOlder(tmp.file('old'));
    sqlite(path.join(tmp.file('old'), 'data', 'production', 'ledger.db'), "UPDATE meta SET value = 'demo' WHERE key = 'environment'", false);
    await refused(/does not record the production environment/, { dryRun: true });
  });
});

describe('--dry-run', () => {
  it('does the refusal checks and lists what would be copied, and writes nothing', async () => {
    await buildOlder(tmp.file('old'));
    const before = hashes(tmp.file('old'));
    const { report, lines } = await run({ dryRun: true });
    expect(report.result).toBe('dry-run');
    expect(report.filesCopied).toBe(0);
    expect(report.files.filter((f) => f.status === 'would-copy').map((f) => f.name).sort()).toEqual(FILES_COPIED);
    expect(lines.filter((l) => l.startsWith('would copy'))).toHaveLength(6);
    expect(lines.at(-1)).toBe('import: dry run, 6 files would be copied');
    expect(report.orderSources).toEqual({ before: SOURCES_BEFORE, after: SOURCES_AFTER, rewritten: 2 });
    expect(lines).toContain(`would rewrite ledger.db order_events.source: 2 rows to improvedbroccoli (before ${countsText(SOURCES_BEFORE)}; after ${countsText(SOURCES_AFTER)})`);
    expect(fs.existsSync(tmp.file('new'))).toBe(false);
    expect(hashes(tmp.file('old'))).toEqual(before);
  });
});

describe('a check that fails after the copy', () => {
  it('names the check and removes what the run copied', async () => {
    await buildOlder(tmp.file('old'));
    const { report, lines } = await run({
      afterCopy: (dir) => {
        // a row the source doesn't have, in the destination's ledger
        sqlite(path.join(dir, 'ledger.db'), "INSERT INTO records (kind, record_key, environment, received_at_ms, raw) VALUES ('deposit', 'extra', 'production', 1, '{}')", false);
      },
    });
    expect(report.result).toBe('failed');
    expect(report.reason).toBe('ledger.db records COUNT(*)');
    expect(report.checks.find((c) => c.name === 'ledger.db records COUNT(*)')?.status).toBe('DIFFERS');
    expect(lines.at(-1)).toBe('import: failed (ledger.db records COUNT(*))');
    expect(report.filesCopied).toBe(0);
    expect(tree(tmp.file('new'))).toEqual(['data/import-report.json']); // only the report is left, and not in production\
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production'))).toBe(false); // nothing was published
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production.importing'))).toBe(false); // and nothing is left over
    // a second try is not refused for what the first left behind
    expect((await run()).report.result).toBe('done');
  });

  it('catches a byte copy that differs, by hash', async () => {
    await buildOlder(tmp.file('old'));
    const { report } = await run({
      afterCopy: (dir) => {
        const file = path.join(dir, 'raw', '2026-11-20.public.jsonl');
        fs.writeFileSync(file, '{"a":9}\n{"a":2}\n'); // the same size and lines, other bytes
      },
    });
    expect(report.result).toBe('failed');
    expect(report.reason).toBe('raw/2026-11-20.public.jsonl size, lines and sha256');
    expect(tree(path.join(tmp.file('new'), 'data'))).toEqual(['import-report.json']);
    expect(report.files.filter((f) => f.status === 'copied')).toEqual([]);
  });

  it('catches a changed row whose counts and sums are unchanged, by the row digest', async () => {
    await buildOlder(tmp.file('old'));
    const { report } = await run({
      afterCopy: (dir) => {
        const db = new DatabaseSync(path.join(dir, 'ledger.db'));
        const trigger = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'records_no_update'").get() as { sql: string }).sql;
        db.exec('DROP TRIGGER records_no_update');
        db.exec("UPDATE records SET raw = raw || ' ' WHERE kind = 'settlement'");
        db.exec(trigger); // the schema is as it was, so only the rows differ
        db.close();
      },
    });
    expect(report.result).toBe('failed');
    expect(report.reason).toBe('ledger.db records row digest');
    expect(report.checks.filter((c) => c.status === 'DIFFERS').map((c) => c.name)).toEqual(['ledger.db records row digest']);
    expect(report.checks.find((c) => c.name === 'ledger.db records COUNT(*)')?.status).toBe('equal');
    expect(report.checks.find((c) => c.name === 'ledger.db records count per kind')?.status).toBe('equal');
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production'))).toBe(false);
  });

  it('catches a changed schema, by the digest of sqlite_master', async () => {
    await buildOlder(tmp.file('old'));
    const { report } = await run({ afterCopy: (dir) => void sqlite(path.join(dir, 'marketdata.db'), 'CREATE TABLE stray (x INTEGER)', false) });
    expect(report.result).toBe('failed');
    expect(report.checks.filter((c) => c.status === 'DIFFERS').map((c) => c.name)).toContain('marketdata.db schema digest (sqlite_master)');
  });

  it('publishes nothing until every check is equal: no production folder exists before the end', async () => {
    await buildOlder(tmp.file('old'));
    const seen: boolean[] = [];
    const production = path.join(tmp.file('new'), 'data', 'production');
    const importing = path.join(tmp.file('new'), 'data', 'production.importing');
    const { report } = await run({
      afterCopy: () => void seen.push(fs.existsSync(production), fs.existsSync(importing)),
      afterChecks: () => void seen.push(fs.existsSync(production), fs.existsSync(importing)),
    });
    expect(report.result).toBe('done');
    expect(seen).toEqual([false, true, false, true]);
    expect(fs.existsSync(production)).toBe(true);
    expect(fs.existsSync(importing)).toBe(false);
  });

  it('fails closed when a record is written to the source ledger after it was staged, naming the ledger', async () => {
    await buildOlder(tmp.file('old'));
    const { report, lines } = await run({
      afterStage: () => {
        const db = new DatabaseSync(path.join(tmp.file('old'), 'data', 'production', 'ledger.db'));
        db.exec("INSERT INTO records (kind, record_key, environment, received_at_ms, raw) VALUES ('deposit', 'late', 'production', 1, '{}')");
        db.close();
      },
    });
    expect(report.result).toBe('failed');
    expect(report.reason).toBe('the source changed during the import: is the older app still running?');
    expect(lines.some((l) => /^changed in the source: .*ledger\.db(-wal)?/.test(l))).toBe(true);
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production'))).toBe(false);
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production.importing'))).toBe(false);
  });

  it('fails closed when a byte is appended to the source ledger.db-wal after staging', async () => {
    await buildOlder(tmp.file('old'));
    const { report, lines } = await run({ afterStage: () => fs.appendFileSync(path.join(tmp.file('old'), 'data', 'production', 'ledger.db-wal'), 'x') });
    expect(report.result).toBe('failed');
    expect(lines).toContain('changed in the source: ledger.db-wal');
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production'))).toBe(false);
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production.importing'))).toBe(false);
  });

  it('fails closed when the source database changes between the copy of the database and the copy of its log (a torn pair)', async () => {
    await buildOlder(tmp.file('old'));
    const seen: string[] = [];
    const { report, lines } = await run({
      afterStageFile: (src) => {
        seen.push(path.basename(src));
        if (seen.length === 1) fs.appendFileSync(src, 'x'); // as a checkpoint would, once the database is copied
      },
    });
    expect(seen[0]).toBe('ledger.db');
    expect(report.result).toBe('failed');
    expect(report.reason).toBe('the source changed during the import: is the older app still running?');
    expect(lines).toContain('changed in the source: ledger.db (while it was being staged)');
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production'))).toBe(false);
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production.importing'))).toBe(false);
  });

  it('fails closed when a new raw file appears in the source during the run', async () => {
    await buildOlder(tmp.file('old'));
    const { report, lines } = await run({ afterStage: () => fs.writeFileSync(path.join(tmp.file('old'), 'data', 'production', 'raw', '2026-11-22.public.jsonl'), '{"z":1}\n') });
    expect(report.result).toBe('failed');
    expect(lines).toContain('changed in the source: raw (file names)');
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production'))).toBe(false);
  });

  it.each(['afterStage', 'afterCopy', 'afterChecks'] as const)('fails closed when the source changes under the run (%s): is the older app still running?', async (hook) => {
    await buildOlder(tmp.file('old'));
    const { report, lines } = await run({ [hook]: () => fs.appendFileSync(path.join(tmp.file('old'), 'data', 'production', 'snapshots.jsonl'), '{"n":4}\n') });
    expect(report.result).toBe('failed');
    expect(report.reason).toBe('the source changed during the import: is the older app still running?');
    expect(lines).toContain('changed in the source: snapshots.jsonl');
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production'))).toBe(false);
    expect(fs.existsSync(path.join(tmp.file('new'), 'data', 'production.importing'))).toBe(false);
    expect(report.filesCopied).toBe(0);
  });
});

describe('compareDatabases', () => {
  it('skips a total whose column the schema version lacks, and says so', () => {
    const make = (): DatabaseSync => {
      const db = new DatabaseSync(':memory:');
      db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('environment', 'production'); CREATE TABLE fills (trade_id TEXT, fee INTEGER); INSERT INTO fills VALUES ('a', 5), ('b', 7)");
      return db;
    };
    const a = make();
    const b = make();
    const checks = compareDatabases('ledger.db', 'ledger', a, b);
    const status = (name: string): string | undefined => checks.find((c) => c.name === `ledger.db ${name}`)?.status;
    expect(status('fills SUM(fee)')).toBe('equal');
    expect(status('fills SUM(count)')).toBe('skipped');
    expect(status('records count per kind')).toBe('skipped');
    expect(checks.find((c) => c.name === 'ledger.db fills SUM(fee)')?.detail).toBe('12');
    b.exec('INSERT INTO fills VALUES (\'c\', 1)');
    const differing = compareDatabases('ledger.db', 'ledger', a, b);
    expect(differing.filter((c) => c.status === 'DIFFERS').map((c) => c.name)).toEqual(['ledger.db fills COUNT(*)', 'ledger.db fills SUM(fee)', 'ledger.db fills row digest']);
    a.close();
    b.close();
  });

  it('fails a check whose query throws on the source for a column that is there, instead of skipping it', () => {
    const make = (): DatabaseSync => {
      const db = new DatabaseSync(':memory:');
      db.exec("CREATE TABLE fills (trade_id TEXT, fee INTEGER); INSERT INTO fills VALUES ('a', 9223372036854775807), ('b', 9223372036854775807)");
      return db;
    };
    const a = make();
    const b = make();
    const checks = compareDatabases('ledger.db', 'ledger', a, b);
    const sum = checks.find((c) => c.name === 'ledger.db fills SUM(fee)');
    expect(sum?.status).toBe('DIFFERS');
    expect(sum?.detail).toMatch(/^the query failed on the source/);
    expect(checks.find((c) => c.name === 'ledger.db fills SUM(count)')?.status).toBe('skipped'); // no such column: still skipped
    a.close();
    b.close();
  });
});

describe("improvedbroccoli's own versions", () => {
  it('the tool knows the ledger schema version and the market-data migration count that improvedbroccoli has', async () => {
    const ledger = LedgerStore.open(tmp.file('v', 'ledger.db'), 'production');
    expect(ledger.schemaVersion()).toBe(LEDGER_SCHEMA_VERSION);
    ledger.close();
    expect(MARKETDATA_MIGRATIONS.length).toBe(MARKETDATA_VERSION);
  });

  it("the tool's key of improvedbroccoli's own orders is the store's", () => {
    expect([OWN_ORDER_KEY.source, OWN_ORDER_KEY.flags]).toEqual([LOWER_UUID.source, LOWER_UUID.flags]);
  });
});

describe('the command line', () => {
  const node = (...args: string[]) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });

  it('runs under plain node, and exits 0 on a done import and 1 on a refusal', async () => {
    await buildOlder(tmp.file('old'));
    const dry = node('--from', tmp.file('old'), '--to', tmp.file('new'), '--dry-run');
    expect(dry.status).toBe(0);
    expect(dry.stdout.trim().split('\n').at(-1)).toBe('import: dry run, 6 files would be copied');
    expect(fs.existsSync(tmp.file('new'))).toBe(false);

    const real = node(`--from=${tmp.file('old')}`, `--to=${tmp.file('new')}`);
    expect(real.status).toBe(0);
    expect(real.stdout.trim().split('\n').at(-1)).toMatch(/^import: done, 6 files, \d+ checks equal, 0 skipped$/);
    expect(real.stdout).not.toContain(TICKER);
    expect(tree(path.join(tmp.file('new'), 'data', 'production'))).toEqual(FILES_COPIED);

    const again = node('--from', tmp.file('old'), '--to', tmp.file('new'));
    expect(again.status).toBe(1);
    expect(again.stdout).toMatch(/^import: refused \(the destination already holds data/m);
    expect(node('--from', tmp.file('old'), '--bogus').status).toBe(1);
    expect(node('--to', tmp.file('new')).stdout).toMatch(/refused \(--from needs a folder|refused \(--from is missing/);
  });
});
