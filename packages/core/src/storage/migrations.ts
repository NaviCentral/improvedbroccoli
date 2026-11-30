/**
 * Versioned schema migrations.
 *
 * The version lives in SQLite's `user_version`. Before any migration touches an
 * existing database, a copy is taken with `node:sqlite`'s online `backup()`,
 * and only the newest few copies are kept; its size and the time it took (the
 * rotation included), and the whole migration's time, are reported, for the
 * start's log line. Each migration runs in its own
 * transaction, so a failure leaves the database at the last good version.
 */
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { backup, type DatabaseSync } from 'node:sqlite';

export interface Migration {
  /** 1, 2, 3, ... with no gaps. */
  version: number;
  name: string;
  up(db: DatabaseSync): void;
}

export interface MigrateOptions {
  /** The database file, used to place and name backups. `:memory:` skips backups. */
  file: string;
  /** How many backups to keep. Default 3. */
  keepBackups?: number;
  now?: () => Date;
}

export interface MigrateResult {
  from: number;
  to: number;
  /** Path of the backup taken first, if any. */
  backup?: string;
  /**
   * The backup's size in bytes, and how long taking it took in milliseconds, when one was taken: the copy, its
   * rename and the removal of the older backups.
   */
  backupBytes?: number;
  backupMs?: number;
  /** How long the whole migration took in milliseconds, the backup included, when anything was migrated. */
  migrateMs?: number;
}

export function userVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  return row.user_version;
}

function checkSequence(migrations: readonly Migration[]): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new Error(`migrations must be numbered 1..n without gaps; got ${m.version} at position ${i + 1}`);
    }
  });
}

export async function migrate(
  db: DatabaseSync,
  migrations: readonly Migration[],
  opts: MigrateOptions,
): Promise<MigrateResult> {
  checkSequence(migrations);
  const latest = migrations.length;
  const from = userVersion(db);
  if (from > latest) {
    throw new Error(`database is at version ${from}, newer than this build (${latest}); refusing to open it`);
  }
  if (from === latest) return { from, to: from };

  const started = performance.now();
  let taken: Backup | undefined;
  if (from > 0 && opts.file !== ':memory:') {
    taken = await takeBackup(db, opts, from);
  }

  for (const m of migrations.slice(from)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      m.up(db);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec('COMMIT');
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK'); // SQLite may have rolled back already; see `transaction` in catalog-store.ts
      throw new Error(`migration ${m.version} (${m.name}) failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return {
    from, to: latest, backup: taken?.path, backupBytes: taken?.bytes, backupMs: taken?.ms,
    migrateMs: Math.round(performance.now() - started),
  };
}

interface Backup {
  path: string;
  bytes: number | undefined;
  /** From the start of the copy to the end of the rotation (the older backups removed): the whole step the report times. */
  ms: number;
}

async function takeBackup(db: DatabaseSync, opts: MigrateOptions, version: number): Promise<Backup> {
  const now = (opts.now ?? (() => new Date()))();
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  const dir = path.dirname(opts.file);
  const base = path.basename(opts.file);
  const target = path.join(dir, `${base}.bak-${stamp}-v${version}`);
  await mkdir(dir, { recursive: true });
  // Written under a temporary name and renamed when complete, so a backup cut short (a kill, a full disk) is never taken for a
  // good one by the rotation below, and cannot push a good one out.
  const partial = `${target}.part`;
  await rm(partial, { force: true });
  const started = performance.now();
  try {
    await backup(db, partial);
    await rename(partial, target);
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }
  const bytes = await stat(target).then((st) => st.size, () => undefined); // only for the log: it must not stop a start
  for (const name of await readdir(dir)) {
    if (name.startsWith(`${base}.bak-`) && name.endsWith('.part')) await rm(path.join(dir, name), { force: true }); // left by an earlier run that died mid-backup
  }

  // Keep the newest few, counting the one just taken, which is never deleted. Order by the
  // stamp and then the version as a NUMBER (v10 is newer than v9). Other files are left alone.
  const keep = Math.max(1, opts.keepBackups ?? 3);
  const pattern = new RegExp(`^${escapeRegExp(base)}\\.bak-(\\d{8}T\\d{6})-v(\\d+)$`);
  const others = (await readdir(dir))
    .map((name) => ({ name, m: pattern.exec(name) }))
    .filter((f): f is { name: string; m: RegExpExecArray } => f.m !== null && f.name !== path.basename(target))
    .map((f) => ({ name: f.name, stamp: f.m[1]!, version: Number(f.m[2]) }))
    .sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.version - b.version));
  for (const f of others.slice(0, Math.max(0, others.length - (keep - 1)))) {
    await rm(path.join(dir, f.name), { force: true });
  }
  return { path: target, bytes, ms: Math.round(performance.now() - started) };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
