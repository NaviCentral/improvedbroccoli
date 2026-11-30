import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKeyFiles } from './key-files';

let dir: string;
beforeEach(async () => {
  dir = path.join(await mkdtemp(path.join(tmpdir(), 'improvedbroccoli-keys-')), 'keys'); // the folder does not exist yet
});
afterEach(async () => {
  await rm(path.dirname(dir), { recursive: true, force: true });
});

const bytes = (s: string) => new TextEncoder().encode(s);

describe('createKeyFiles', () => {
  it('creates the folder on the first write, and reads back what was written', async () => {
    const files = createKeyFiles(dir);
    expect(await files.read('read.enc')).toBeNull();
    await files.writeAll([{ name: 'read.enc', data: bytes('one') }, { name: 'keys.json', data: bytes('{}') }]);
    expect(Buffer.from((await files.read('read.enc'))!).toString()).toBe('one');
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc']);
  });

  it('leaves no temporary file behind when it succeeds', async () => {
    const files = createKeyFiles(dir);
    await files.writeAll([{ name: 'a.enc', data: bytes('x') }]);
    expect((await readdir(dir)).some((f) => f.endsWith('.tmp'))).toBe(false);
  });

  it('leaves the old files, and no temporary files, if a write fails part-way', async () => {
    const files = createKeyFiles(dir);
    await files.writeAll([{ name: 'read.enc', data: bytes('OLD') }]);
    // The second entry cannot be written (its name points into a folder that does not exist).
    await expect(files.writeAll([{ name: 'read.enc', data: bytes('NEW') }, { name: 'missing-folder/x.enc', data: bytes('y') }])).rejects.toThrow();
    expect(Buffer.from((await files.read('read.enc'))!).toString()).toBe('OLD');
    expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('replaces an existing file', async () => {
    const files = createKeyFiles(dir);
    await files.writeAll([{ name: 'read.enc', data: bytes('one') }]);
    await files.writeAll([{ name: 'read.enc', data: bytes('two') }]);
    expect(await readFile(path.join(dir, 'read.enc'), 'utf8')).toBe('two');
  });

  it('removes a file, and does not mind one that is not there', async () => {
    const files = createKeyFiles(dir);
    await files.writeAll([{ name: 'read.enc', data: bytes('one') }]);
    await files.remove('read.enc');
    await files.remove('read.enc');
    await files.remove('never-existed.enc');
    expect(await files.read('read.enc')).toBeNull();
  });

  it('rethrows a read error that is not "no such file", so it is never mistaken for "no key"', async () => {
    const files = createKeyFiles(dir);
    await mkdir(path.join(dir, 'a-folder'), { recursive: true });
    await expect(files.read('a-folder')).rejects.toMatchObject({ code: 'EISDIR' }); // a folder where a file should be
  });

  it('writes each file as owner-only where the system has Unix modes', async () => {
    const files = createKeyFiles(dir);
    await files.writeAll([{ name: 'read.enc', data: bytes('one') }]);
    const info = await stat(path.join(dir, 'read.enc'));
    expect(info.isFile()).toBe(true);
    // Windows has no Unix modes: there, only the folder's own permissions apply (it lives under the user's profile).
    if (process.platform !== 'win32') expect(info.mode & 0o077).toBe(0);
  });
});

describe('a write that fails while the files are being renamed into place', () => {
  const files3 = [{ name: 'read.enc', data: bytes('NEW-READ') }, { name: 'trading.enc', data: bytes('NEW-TRADE') }, { name: 'keys.json', data: bytes('NEW-META') }];
  const seed = async (dirPath: string) => {
    const f = createKeyFiles(dirPath);
    await f.writeAll([{ name: 'read.enc', data: bytes('OLD-READ') }, { name: 'trading.enc', data: bytes('OLD-TRADE') }, { name: 'keys.json', data: bytes('OLD-META') }]);
  };
  const contents = async () => Object.fromEntries(await Promise.all(['read.enc', 'trading.enc', 'keys.json'].map(async (n) => [n, await readFile(path.join(dir, n), 'utf8').catch(() => null)])));
  /** A rename that works until the nth call (counting every rename), then fails: a file locked by a scanner. */
  const failingFrom = (n: number, then = true) => {
    let calls = 0;
    return async (from: string, to: string) => {
      calls += 1;
      if (calls >= n && (then || calls === n)) throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
      await rename(from, to);
    };
  };

  it('puts every old file back when the second replacement fails, and leaves nothing else behind', async () => {
    await seed(dir);
    // Renames per file: old -> .bak, then new -> final. Call 4 is the second file's new -> final, after its old file was moved away.
    const files = createKeyFiles(dir, { rename: failingFrom(4, false) });
    await expect(files.writeAll(files3)).rejects.toThrow('EBUSY');
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
  });

  it('puts the old files back when the very last replacement fails too', async () => {
    await seed(dir);
    const files = createKeyFiles(dir, { rename: failingFrom(6, false) });
    await expect(files.writeAll(files3)).rejects.toThrow('EBUSY');
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
  });

  it('removes a file that did not exist before, when the write is undone', async () => {
    const f0 = createKeyFiles(dir);
    await f0.writeAll([{ name: 'keys.json', data: bytes('OLD-META') }]);
    const files = createKeyFiles(dir, { rename: failingFrom(3, false) }); // keys.json: old->.bak, new->final; then the new file: fails
    await expect(files.writeAll([{ name: 'keys.json', data: bytes('NEW-META') }, { name: 'read.enc', data: bytes('NEW-READ') }])).rejects.toThrow('EBUSY');
    expect((await readdir(dir)).sort()).toEqual(['keys.json']);
    expect(await readFile(path.join(dir, 'keys.json'), 'utf8')).toBe('OLD-META');
  });

  it('says so when even the undoing fails, and the next start finishes the undoing before anything is read', async () => {
    await seed(dir);
    const files = createKeyFiles(dir, { rename: failingFrom(4) }); // every rename from the fourth on fails, the undoing included
    await expect(files.writeAll(files3)).rejects.toMatchObject({ name: 'FilesInconsistentError' });
    // What is on disk now is a mixture (the journal says what was being done).
    expect((await readdir(dir)).includes('keys.txn')).toBe(true);
    // A later start (a new object, working renames) rolls back before the first read.
    const later = createKeyFiles(dir);
    expect(Buffer.from((await later.read('read.enc'))!).toString()).toBe('OLD-READ');
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
  });

  it('does not carry on over a half-restored state in the same process: the next call runs the recovery again', async () => {
    await seed(dir);
    // A write whose rollback cannot run: renames 1-3 work, the 4th and every later one fail.
    let calls = 0;
    const stuck = createKeyFiles(dir, { rename: async (from, to) => { calls += 1; if (calls >= 4) throw new Error('EBUSY'); await rename(from, to); } });
    await expect(stuck.writeAll(files3)).rejects.toMatchObject({ name: 'FilesInconsistentError' });
    await expect(stuck.read('read.enc')).rejects.toMatchObject({ name: 'FilesInconsistentError' }); // still locked: refuses, never a mixed read
    calls = -1000; // unlocked
    expect(Buffer.from((await stuck.read('read.enc'))!).toString()).toBe('OLD-READ'); // the recovery ran and the old files stand
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
  });

  it('undoes a write that a crash interrupted (journal, backups and temporary files left behind)', async () => {
    await seed(dir);
    // The state after a crash in the middle: read.enc replaced, trading.enc moved to its backup, the third still old.
    await writeFile(path.join(dir, 'keys.txn'), JSON.stringify({ names: ['read.enc', 'trading.enc', 'keys.json'], hadOld: ['read.enc', 'trading.enc', 'keys.json'] }));
    await rename(path.join(dir, 'read.enc'), path.join(dir, 'read.enc.bak'));
    await writeFile(path.join(dir, 'read.enc'), 'NEW-READ');
    await rename(path.join(dir, 'trading.enc'), path.join(dir, 'trading.enc.bak'));
    await writeFile(path.join(dir, 'trading.enc.tmp'), 'NEW-TRADE');
    await writeFile(path.join(dir, 'keys.json.tmp'), 'NEW-META');
    const files = createKeyFiles(dir);
    expect(Buffer.from((await files.read('trading.enc'))!).toString()).toBe('OLD-TRADE');
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
  });

  it('keeps a write that was committed (no journal) and only sweeps the leftovers', async () => {
    await seed(dir);
    const f = createKeyFiles(dir);
    await f.writeAll(files3);
    await writeFile(path.join(dir, 'read.enc.bak'), 'STALE');
    await writeFile(path.join(dir, 'trading.enc.tmp'), 'STALE');
    const later = createKeyFiles(dir);
    expect(Buffer.from((await later.read('read.enc'))!).toString()).toBe('NEW-READ');
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
  });

  it('discards a journal that was cut off while being written: nothing had been replaced, so the old files stand', async () => {
    for (const cutOff of ['', '{"names":["read.enc","trad', '{not json', 'null', '{}', '[]', '{"names":"read.enc","hadOld":[]}', '{"names":["read.enc"]}', '{"names":["read.enc","trading.enc"],"hadOld":"read.enc"}', '{"hadOld":["read.enc"]}', '{"names":[1],"hadOld":[]}', '{"names":["read.enc"],"hadOld":[null]}']) {
      await rm(dir, { recursive: true, force: true });
      await seed(dir);
      await writeFile(path.join(dir, 'keys.txn'), cutOff);
      await writeFile(path.join(dir, 'read.enc.tmp'), 'NEW-READ');
      const files = createKeyFiles(dir);
      expect(Buffer.from((await files.read('read.enc'))!).toString()).toBe('OLD-READ');
      expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
      expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
      await files.writeAll(files3); // and the store is usable again
      expect(Buffer.from((await files.read('read.enc'))!).toString()).toBe('NEW-READ');
    }
  }, 60_000); // a dozen rounds of flushed writes: more than 15 s on a slow CI runner

  it('treats a journal with a name that leaves the folder, or names nothing, as malformed: nothing outside the folder is touched', async () => {
    const outside = path.join(path.dirname(dir), 'outside.enc');
    const bad = ['../outside.enc', '..', '', 'a/b.enc', 'a\\b.enc', '/outside.enc', 'x..enc', '..\\outside.enc'];
    for (const name of bad) {
      for (const journal of [{ names: [name], hadOld: [] }, { names: ['read.enc'], hadOld: [name] }]) {
        await rm(dir, { recursive: true, force: true });
        await seed(dir);
        await writeFile(outside, 'OUTSIDE');
        await writeFile(path.join(dir, 'keys.txn'), JSON.stringify(journal));
        const files = createKeyFiles(dir);
        expect(Buffer.from((await files.read('read.enc'))!).toString()).toBe('OLD-READ');
        expect(await readFile(outside, 'utf8')).toBe('OUTSIDE'); // a name of `../outside.enc` would have been removed
        expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']); // the malformed journal is discarded
      }
    }
  }, 60_000); // a dozen rounds of flushed writes: more than 15 s on a slow CI runner

  it('puts the backups back when the journal is damaged although renames had begun (a truncated file after a power loss)', async () => {
    await seed(dir);
    // The state in the middle of the renames: read.enc replaced, trading.enc moved to its backup, keys.json still old...
    await rename(path.join(dir, 'read.enc'), path.join(dir, 'read.enc.bak'));
    await writeFile(path.join(dir, 'read.enc'), 'NEW-READ');
    await rename(path.join(dir, 'trading.enc'), path.join(dir, 'trading.enc.bak'));
    await writeFile(path.join(dir, 'trading.enc.tmp'), 'NEW-TRADE');
    // ...and a journal that is not whole any more.
    for (const damaged of ['', '{"names":["read.enc","trad']) {
      await writeFile(path.join(dir, 'keys.txn'), damaged);
      const files = createKeyFiles(dir);
      expect(Buffer.from((await files.read('read.enc'))!).toString()).toBe('OLD-READ');
      expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
      expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
      // set the same state up again for the next kind of damage
      await rename(path.join(dir, 'read.enc'), path.join(dir, 'read.enc.bak'));
      await writeFile(path.join(dir, 'read.enc'), 'NEW-READ');
      await rename(path.join(dir, 'trading.enc'), path.join(dir, 'trading.enc.bak'));
    }
  });

  it('says so when the backups cannot be put back for a damaged journal', async () => {
    await seed(dir);
    await rename(path.join(dir, 'read.enc'), path.join(dir, 'read.enc.bak'));
    await writeFile(path.join(dir, 'keys.txn'), '');
    const files = createKeyFiles(dir, { rename: async () => Promise.reject(new Error('EBUSY')) });
    await expect(files.read('read.enc')).rejects.toMatchObject({ name: 'FilesInconsistentError' });
    expect((await readdir(dir)).includes('read.enc.bak')).toBe(true); // the backup was not swept
  });

  it('treats a journal that vanished between the listing and the read as no journal', async () => {
    await seed(dir);
    await writeFile(path.join(dir, 'keys.txn'), '{"names":["read.enc"],"hadOld":["read.enc"]}');
    const files = createKeyFiles(dir, { readText: async () => Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })) });
    expect(Buffer.from((await files.read('read.enc'))!).toString()).toBe('OLD-READ');
    expect((await readdir(dir)).includes('keys.txn')).toBe(false);
  });

  it('a journal that vanished is a committed write: no backup is put back over the committed file, the leftovers are swept', async () => {
    await seed(dir);
    // The state after a commit whose clean-up had not run: the NEW file stands, its backup holds the OLD one.
    await writeFile(path.join(dir, 'read.enc'), 'NEW-READ');
    await writeFile(path.join(dir, 'read.enc.bak'), 'OLD-READ');
    await writeFile(path.join(dir, 'keys.txn'), JSON.stringify({ names: ['read.enc'], hadOld: ['read.enc'] }));
    const files = createKeyFiles(dir, { readText: async () => Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })) });
    expect(Buffer.from((await files.read('read.enc'))!).toString()).toBe('NEW-READ');
    expect(await contents()).toEqual({ 'read.enc': 'NEW-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
  });

  it('does not discard a journal it merely failed to READ (a lock, an I/O error): the call fails, the backups stay, and a later call can recover', async () => {
    await seed(dir);
    // The state after a crash in the middle of the renames, with a complete journal...
    await writeFile(path.join(dir, 'keys.txn'), JSON.stringify({ names: ['read.enc', 'trading.enc', 'keys.json'], hadOld: ['read.enc', 'trading.enc', 'keys.json'] }));
    await rename(path.join(dir, 'trading.enc'), path.join(dir, 'trading.enc.bak'));
    await writeFile(path.join(dir, 'read.enc'), 'NEW-READ');
    await writeFile(path.join(dir, 'read.enc.bak'), 'OLD-READ');
    // ...whose journal cannot be read right now. A folder in its place gives a read error that is not "no such file".
    const journal = path.join(dir, 'keys.txn');
    await rm(journal);
    await mkdir(journal);
    const files = createKeyFiles(dir);
    await expect(files.read('read.enc')).rejects.toMatchObject({ code: 'EISDIR' });
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'keys.txn', 'read.enc', 'read.enc.bak', 'trading.enc.bak']); // nothing swept, nothing discarded
    // The lock goes away (here: a real journal appears), and the recovery then puts the old files back.
    await rm(journal, { recursive: true });
    await writeFile(journal, JSON.stringify({ names: ['read.enc', 'trading.enc', 'keys.json'], hadOld: ['read.enc', 'trading.enc', 'keys.json'] }));
    expect(Buffer.from((await files.read('trading.enc'))!).toString()).toBe('OLD-TRADE');
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
  });

  it('removes a stale backup of an earlier write before it starts, so a rollback cannot bring back older content', async () => {
    await seed(dir);
    let calls = 0;
    let failAt = -1;
    const files = createKeyFiles(dir, {
      rename: async (from, to) => {
        calls += 1;
        if (calls === failAt) throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
        await rename(from, to);
      },
    });
    await files.writeAll(files3); // committed: the files now hold the NEW content
    await writeFile(path.join(dir, 'keys.json.bak'), 'STALE-OLD-OLD'); // a backup whose removal had failed
    calls = 0;
    failAt = 3; // the next write: read.enc is replaced, then keys.json cannot be moved to its backup
    await expect(files.writeAll([{ name: 'read.enc', data: bytes('NEXT-READ') }, { name: 'keys.json', data: bytes('NEXT-META') }, { name: 'trading.enc', data: bytes('NEXT-TRADE') }])).rejects.toThrow('EBUSY');
    expect(await contents()).toEqual({ 'read.enc': 'NEW-READ', 'trading.enc': 'NEW-TRADE', 'keys.json': 'NEW-META' });
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
  });

  it('changes nothing when a stale backup cannot be removed', async () => {
    await seed(dir);
    let locked = false;
    const files = createKeyFiles(dir, { rm: async (f, o) => (locked && f.endsWith('.bak') ? Promise.reject(new Error('EBUSY: held by a scan')) : rm(f, o)) });
    await files.read('keys.json'); // the first use (recovery) is done
    await writeFile(path.join(dir, 'read.enc.bak'), 'STALE');
    locked = true;
    await expect(files.writeAll(files3)).rejects.toThrow('EBUSY');
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
    expect((await readdir(dir)).some((f) => f.endsWith('.tmp') || f === 'keys.txn')).toBe(false);
  });

  it('changes nothing when the journal cannot be written', async () => {
    await seed(dir);
    const files = createKeyFiles(dir, { write: async (f, d) => (f.endsWith('keys.txn') ? Promise.reject(new Error('ENOSPC')) : writeFile(f, d)) });
    await expect(files.writeAll(files3)).rejects.toThrow('ENOSPC');
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
  });

  it('a restore whose backup is missing goes on, without looking the backup up first (a failing stat of the backup does not matter)', async () => {
    await seed(dir);
    const eperm = (f: string) => Object.assign(new Error(`EPERM: ${f}`), { code: 'EPERM' });
    // The first rename (old -> .bak) fails, so no backup exists when the rollback asks for it.
    const files = createKeyFiles(dir, { rename: failingFrom(1, false), stat: async (f) => (f.endsWith('.bak') ? Promise.reject(eperm(f)) : stat(f)) });
    await expect(files.writeAll(files3)).rejects.toThrow('EBUSY'); // the write's own error, not FilesInconsistentError
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
  });

  it('a restore whose backup move fails with ENOENT goes on, and with any other error it still fails', async () => {
    await seed(dir);
    const journal = JSON.stringify({ names: ['read.enc'], hadOld: ['read.enc'] });
    await writeFile(path.join(dir, 'keys.txn'), journal); // a journal, and no backup at all
    const missing = createKeyFiles(dir, { rename: async () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })) });
    expect(Buffer.from((await missing.read('read.enc'))!).toString()).toBe('OLD-READ');
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);

    await writeFile(path.join(dir, 'keys.txn'), journal);
    const other = createKeyFiles(dir, { rename: async () => Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })) });
    await expect(other.read('read.enc')).rejects.toMatchObject({ name: 'FilesInconsistentError' });
    expect((await readdir(dir)).includes('keys.txn')).toBe(true); // the journal stays, so the next call tries again
  });

  it('puts the old files back when the commit (deleting the journal) fails', async () => {
    await seed(dir);
    // The commit deletes the journal without `force`; the clean-ups use `force`.
    const files = createKeyFiles(dir, { rm: async (f, o) => (f.endsWith('keys.txn') && !o?.force ? Promise.reject(new Error('EBUSY: journal')) : rm(f, o)) });
    await expect(files.writeAll(files3)).rejects.toThrow('EBUSY');
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
  });
});

describe('operations that overlap', () => {
  const slowRename = async (from: string, to: string) => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    await rename(from, to);
  };

  it('run one at a time, in the order asked: a read never sees the middle of a write', async () => {
    const files = createKeyFiles(dir, { rename: slowRename });
    await files.writeAll([{ name: 'read.enc', data: bytes('FIRST') }, { name: 'keys.json', data: bytes('FIRST-META') }]);
    const w1 = files.writeAll([{ name: 'read.enc', data: bytes('SECOND') }, { name: 'keys.json', data: bytes('SECOND-META') }]);
    const r1 = files.read('read.enc'); // asked while w1 is in the middle of its renames
    const w2 = files.writeAll([{ name: 'read.enc', data: bytes('THIRD') }, { name: 'keys.json', data: bytes('THIRD-META') }]);
    const r2 = files.read('keys.json');
    await Promise.all([w1, w2]);
    expect(Buffer.from((await r1)!).toString()).toBe('SECOND'); // after w1, before w2, never null
    expect(Buffer.from((await r2)!).toString()).toBe('THIRD-META');
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc']);
  });

  it('a remove asked while a write is in flight runs after it', async () => {
    const files = createKeyFiles(dir, { rename: slowRename });
    await files.writeAll([{ name: 'read.enc', data: bytes('FIRST') }]);
    const w = files.writeAll([{ name: 'read.enc', data: bytes('SECOND') }]);
    const r = files.remove('read.enc'); // asked while w is in the middle of its renames
    const after = files.read('read.enc');
    await Promise.all([w, r]);
    expect(await after).toBeNull(); // removed after the write, not before it (which would leave 'SECOND')
    expect(await readdir(dir)).toEqual([]);
  });

  it('go on after one of them failed', async () => {
    let fail = true;
    const files = createKeyFiles(dir, { write: async (f, d) => (fail && f.endsWith('read.enc.tmp') ? ((fail = false), Promise.reject(new Error('ENOSPC'))) : writeFile(f, d)) });
    const bad = files.writeAll([{ name: 'read.enc', data: bytes('X') }]);
    const good = files.writeAll([{ name: 'read.enc', data: bytes('Y') }]);
    await expect(bad).rejects.toThrow('ENOSPC');
    await good;
    expect(Buffer.from((await files.read('read.enc'))!).toString()).toBe('Y');
  });
});

describe('Windows lock retries (docs/desktop.md, "Keys")', () => {
  const lock = (code: string) => Object.assign(new Error(`${code}: locked by a scan`), { code });
  const seedOne = async () => {
    await createKeyFiles(dir).writeAll([{ name: 'read.enc', data: bytes('OLD') }]);
  };
  const pauses = () => {
    const list: number[] = [];
    return { list, sleep: async (ms: number) => void list.push(ms) };
  };

  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    it(`retries a rename that fails twice with ${code}, 100 ms apart, and then succeeds`, async () => {
      await seedOne();
      let calls = 0;
      const { list, sleep } = pauses();
      const files = createKeyFiles(dir, {}, { sleep, system: { rename: async (from, to) => { calls += 1; if (calls <= 2) throw lock(code); await rename(from, to); } } });
      await files.writeAll([{ name: 'read.enc', data: bytes('NEW') }]);
      expect(list).toEqual([100, 100]);
      expect(calls).toBe(4); // the first rename took 3 tries, the second 1
      expect(await readFile(path.join(dir, 'read.enc'), 'utf8')).toBe('NEW');
      expect((await readdir(dir)).sort()).toEqual(['read.enc']);
    });
  }

  it('gives up after 5 tries and throws the last error; the old file stands and nothing is left behind', async () => {
    await seedOne();
    let calls = 0;
    const { list, sleep } = pauses();
    const files = createKeyFiles(dir, {}, { sleep, system: { rename: async (from, to) => { if (from.endsWith('.bak')) return rename(from, to); calls += 1; throw lock('EBUSY'); } } });
    await expect(files.writeAll([{ name: 'read.enc', data: bytes('NEW') }])).rejects.toMatchObject({ code: 'EBUSY' });
    expect(calls).toBe(5);
    expect(list).toEqual([100, 100, 100, 100]);
    expect(await readFile(path.join(dir, 'read.enc'), 'utf8')).toBe('OLD');
    expect((await readdir(dir)).sort()).toEqual(['read.enc']);
  });

  it('does not retry an error that is not a lock (ENOSPC)', async () => {
    await seedOne();
    let calls = 0;
    const { list, sleep } = pauses();
    const files = createKeyFiles(dir, {}, { sleep, system: { rename: async (from, to) => { if (from.endsWith('.bak')) return rename(from, to); calls += 1; throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); } } });
    await expect(files.writeAll([{ name: 'read.enc', data: bytes('NEW') }])).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(calls).toBe(1);
    expect(list).toEqual([]);
  });

  it('retries a remove (the commit deleting the journal) that fails twice, and a write that fails twice', async () => {
    await seedOne();
    let removes = 0;
    let writes = 0;
    const { list, sleep } = pauses();
    const files = createKeyFiles(dir, {}, {
      sleep,
      system: {
        rm: async (f, o) => { removes += 1; if (removes <= 2) throw lock('EPERM'); await rm(f, o); },
        write: async (f, d) => { writes += 1; if (writes <= 2) throw lock('EACCES'); await writeFile(f, d); },
      },
    });
    await files.writeAll([{ name: 'read.enc', data: bytes('NEW') }]);
    expect(writes).toBe(4); // the temporary file took 3 tries, the journal 1
    expect(removes).toBeGreaterThanOrEqual(3);
    expect(list).toHaveLength(4);
    expect(list.every((ms) => ms === 100)).toBe(true);
    expect(await readFile(path.join(dir, 'read.enc'), 'utf8')).toBe('NEW');
    expect((await readdir(dir)).sort()).toEqual(['read.enc']);
  });

  it('gives up on a remove that always fails, with the last error', async () => {
    await seedOne();
    const { sleep } = pauses();
    const files = createKeyFiles(dir, {}, { sleep, system: { rm: async () => { throw lock('EACCES'); } } });
    await expect(files.remove('read.enc')).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('stale backups, leftovers and the order of operations', () => {
  const seed = async () => {
    await createKeyFiles(dir).writeAll([{ name: 'read.enc', data: bytes('OLD-READ') }, { name: 'trading.enc', data: bytes('OLD-TRADE') }, { name: 'keys.json', data: bytes('OLD-META') }]);
  };
  const contents = async () => Object.fromEntries(await Promise.all(['read.enc', 'trading.enc', 'keys.json'].map(async (n) => [n, await readFile(path.join(dir, n), 'utf8').catch(() => null)])));
  /** The state after a crash in the middle of a write of all three: read.enc replaced, trading.enc moved to its backup, keys.json still old. */
  const crash = async () => {
    await writeFile(path.join(dir, 'keys.txn'), JSON.stringify({ names: ['read.enc', 'trading.enc', 'keys.json'], hadOld: ['read.enc', 'trading.enc', 'keys.json'] }));
    await rename(path.join(dir, 'read.enc'), path.join(dir, 'read.enc.bak'));
    await writeFile(path.join(dir, 'read.enc'), 'NEW-READ');
    await rename(path.join(dir, 'trading.enc'), path.join(dir, 'trading.enc.bak'));
    await writeFile(path.join(dir, 'trading.enc.tmp'), 'NEW-TRADE');
  };

  it('a write removes every backup, so a later truncated journal cannot bring back a stale key', async () => {
    await seed();
    const files = createKeyFiles(dir);
    await files.writeAll([{ name: 'read.enc', data: bytes('NEW-READ') }, { name: 'trading.enc', data: bytes('NEW-TRADE') }]); // committed
    await writeFile(path.join(dir, 'trading.enc.bak'), 'STALE-OLD-OLD'); // a backup whose removal had failed
    await files.writeAll([{ name: 'read.enc', data: bytes('NEXT-READ') }]); // a write of other names
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
    // A crash that left a journal cut off, and a start of the app:
    await writeFile(path.join(dir, 'keys.txn'), '{"names":["read.enc"');
    const later = createKeyFiles(dir);
    expect(Buffer.from((await later.read('trading.enc'))!).toString()).toBe('NEW-TRADE');
    expect(await contents()).toEqual({ 'read.enc': 'NEXT-READ', 'trading.enc': 'NEW-TRADE', 'keys.json': 'OLD-META' });
  });

  it("remove also takes the name's backup and temporary file, and does not mind that they are missing", async () => {
    await seed();
    const files = createKeyFiles(dir);
    await files.read('keys.json'); // the recovery's sweep would take leftovers first, so plant them after it has run
    await writeFile(path.join(dir, 'read.enc.bak'), 'OLD-KEY-COPY');
    await writeFile(path.join(dir, 'read.enc.tmp'), 'OLD-KEY-COPY');
    await writeFile(path.join(dir, 'trading.enc.bak'), 'OTHER');
    await files.remove('read.enc');
    await files.remove('read.enc');
    await files.remove('never-existed.enc');
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'trading.enc', 'trading.enc.bak']);
  });

  it('remove takes the file last: when a backup cannot be removed the call fails and the key file is still there, and trying again works', async () => {
    await seed();
    let locked = false;
    const files = createKeyFiles(dir, { rm: async (f, o) => (locked && f.endsWith('.bak') ? Promise.reject(new Error('EBUSY: held by a scan')) : rm(f, o)) });
    await files.read('keys.json'); // the recovery's sweep is done
    await writeFile(path.join(dir, 'read.enc.bak'), 'OLD-KEY-COPY');
    await writeFile(path.join(dir, 'read.enc.tmp'), 'OLD-KEY-COPY');
    locked = true;
    await expect(files.remove('read.enc')).rejects.toThrow('EBUSY');
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' }); // never a removed key with a copy left
    locked = false;
    await files.remove('read.enc');
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'trading.enc']);
  });

  it('remove takes the temporary copy before the file too: when it cannot be removed the call fails and the key file is still there', async () => {
    await seed();
    let locked = false;
    const files = createKeyFiles(dir, { rm: async (f, o) => (locked && f.endsWith('.tmp') ? Promise.reject(new Error('EBUSY: held by a scan')) : rm(f, o)) });
    await files.read('keys.json'); // the recovery's sweep is done
    await writeFile(path.join(dir, 'read.enc.tmp'), 'OLD-KEY-COPY');
    locked = true;
    await expect(files.remove('read.enc')).rejects.toThrow('EBUSY');
    expect((await contents())['read.enc']).toBe('OLD-READ');
  });

  it('a rollback removes a file the failed write created, and puts back the one it replaced', async () => {
    await seed();
    // new.enc did not exist: it is placed first; then read.enc's replacement fails (the rename of its temporary file into place).
    const files = createKeyFiles(dir, {
      rename: async (from, to) => {
        if (from.endsWith('read.enc.tmp') && to.endsWith('read.enc')) throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
        await rename(from, to);
      },
    });
    await expect(files.writeAll([{ name: 'new.enc', data: bytes('NEW') }, { name: 'read.enc', data: bytes('NEW-READ') }])).rejects.toThrow('EBUSY');
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']); // new.enc removed, nothing left over
  });

  it('the sweep after the recovery is best-effort: a leftover that cannot be deleted does not make a read fail', async () => {
    await seed();
    await writeFile(path.join(dir, 'x.tmp'), 'LEFTOVER');
    await writeFile(path.join(dir, 'y.bak'), 'LEFTOVER');
    await writeFile(path.join(dir, 'z.tmp'), 'LEFTOVER');
    const files = createKeyFiles(dir, { rm: async (f, o) => (f.endsWith('y.bak') ? Promise.reject(Object.assign(new Error(`EBUSY: ${f}`), { code: 'EBUSY' })) : rm(f, o)) });
    expect(Buffer.from((await files.read('read.enc'))!).toString()).toBe('OLD-READ');
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc', 'y.bak']); // the others were swept
    expect(Buffer.from((await files.read('read.enc'))!).toString()).toBe('OLD-READ'); // and the recovery is not repeated
  });

  it('a stat error that is not "no such file" fails the write before anything is replaced', async () => {
    await seed();
    const files = createKeyFiles(dir, { stat: async (f) => (f.endsWith('read.enc') ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })) : stat(f)) });
    await expect(files.writeAll([{ name: 'read.enc', data: bytes('NEW-READ') }, { name: 'trading.enc', data: bytes('NEW-TRADE') }])).rejects.toMatchObject({ code: 'EACCES' });
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']); // no backup, journal or temporary file
  });

  it('a write as the first call after a crash recovers the crashed write first', async () => {
    await seed();
    await crash();
    const files = createKeyFiles(dir);
    await files.writeAll([{ name: 'read.enc', data: bytes('LATER-READ') }]);
    // trading.enc was only in its backup: it is back, and the crashed write's other files are the old ones
    expect(await contents()).toEqual({ 'read.enc': 'LATER-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
    expect((await readdir(dir)).sort()).toEqual(['keys.json', 'read.enc', 'trading.enc']);
  });

  it('a remove as the first call after a crash recovers the crashed write first', async () => {
    await seed();
    await crash();
    await createKeyFiles(dir).remove('keys.json');
    expect(await contents()).toEqual({ 'read.enc': 'OLD-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': null });
  });

  it('a conditional write as the first call after a crash recovers the crashed write first', async () => {
    await seed();
    await crash();
    // read.enc held NEW-READ in the crash; after the recovery it holds OLD-READ, so a write expecting the old bytes goes through
    expect(await createKeyFiles(dir).writeIfUnchanged('read.enc', bytes('OLD-READ'), bytes('LATER-READ'))).toBe(true);
    expect(await contents()).toEqual({ 'read.enc': 'LATER-READ', 'trading.enc': 'OLD-TRADE', 'keys.json': 'OLD-META' });
  });
});

describe('writeIfUnchanged', () => {
  it('replaces the file when its bytes are still the expected ones', async () => {
    const files = createKeyFiles(dir);
    await files.writeAll([{ name: 'read.enc', data: bytes('one') }]);
    expect(await files.writeIfUnchanged('read.enc', bytes('one'), bytes('two'))).toBe(true);
    expect(await readFile(path.join(dir, 'read.enc'), 'utf8')).toBe('two');
    expect((await readdir(dir)).sort()).toEqual(['read.enc']);
  });

  it('refuses, and writes nothing, when the file changed meanwhile', async () => {
    const files = createKeyFiles(dir);
    await files.writeAll([{ name: 'read.enc', data: bytes('newer') }]);
    expect(await files.writeIfUnchanged('read.enc', bytes('one'), bytes('two'))).toBe(false);
    expect(await files.writeIfUnchanged('read.enc', bytes('newe'), bytes('two'))).toBe(false); // a prefix is not the same bytes
    expect(await readFile(path.join(dir, 'read.enc'), 'utf8')).toBe('newer');
    expect((await readdir(dir)).sort()).toEqual(['read.enc']);
  });

  it('refuses, and writes nothing, when the file is gone', async () => {
    const files = createKeyFiles(dir);
    await files.writeAll([{ name: 'keys.json', data: bytes('{}') }]);
    expect(await files.writeIfUnchanged('read.enc', bytes('one'), bytes('two'))).toBe(false);
    expect((await readdir(dir)).sort()).toEqual(['keys.json']);
  });

  it('is undone like any write when a rename fails', async () => {
    await createKeyFiles(dir).writeAll([{ name: 'read.enc', data: bytes('one') }]);
    let calls = 0;
    const files = createKeyFiles(dir, { rename: async (from, to) => { calls += 1; if (calls === 2) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); await rename(from, to); } });
    await expect(files.writeIfUnchanged('read.enc', bytes('one'), bytes('two'))).rejects.toThrow('EBUSY');
    expect(await readFile(path.join(dir, 'read.enc'), 'utf8')).toBe('one');
    expect((await readdir(dir)).sort()).toEqual(['read.enc']);
  });

  it('waits its turn behind a write in flight, and compares against what that write left', async () => {
    const slowRename = async (from: string, to: string) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      await rename(from, to);
    };
    const files = createKeyFiles(dir, { rename: slowRename });
    await files.writeAll([{ name: 'read.enc', data: bytes('one') }]);
    const w = files.writeAll([{ name: 'read.enc', data: bytes('two') }]);
    const stale = files.writeIfUnchanged('read.enc', bytes('one'), bytes('three')); // 'one' is gone by its turn
    const fresh = files.writeIfUnchanged('read.enc', bytes('two'), bytes('four'));
    await w;
    expect(await stale).toBe(false);
    expect(await fresh).toBe(true);
    expect(await readFile(path.join(dir, 'read.enc'), 'utf8')).toBe('four');
  });
});
