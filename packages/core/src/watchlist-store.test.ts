import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { useTempDir } from './test-support/temp-dir';
import { DEFAULT_LIST_NAME, isListName, MAX_ITEMS_PER_LIST, MAX_RECORDED, MAX_WATCHLISTS, WatchlistError, WatchlistStore } from './watchlist-store';

const tmp = useTempDir('improvedbroccoli-wl-');

const open = (over: { log?: (l: string) => void } = {}) => new WatchlistStore({ dir: tmp.dir, readRetryMs: 1, ...over });
const { file } = tmp;
const names = (lists: { name: string }[]) => lists.map((l) => l.name);
const tickers = (lists: { name: string; items: { ticker: string }[] }[], list: string) => lists.find((l) => l.name === list)!.items.map((i) => i.ticker);

describe('the watchlists', () => {
  it('a first start has one empty list, and writes nothing until something changes', async () => {
    const s = open();
    expect(await s.get()).toEqual({ lists: [{ name: DEFAULT_LIST_NAME, items: [] }], recorded: [] });
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it('keeps lists and their markets across a restart, in the order they were added', async () => {
    const a = open();
    await a.add(DEFAULT_LIST_NAME, 'KXA-1');
    await a.create('Games');
    await a.add('Games', 'KXG-1');
    await a.add('Games', 'KXG-2');
    await a.add(DEFAULT_LIST_NAME, 'KXA-2');
    const b = (await open().get()).lists;
    expect(names(b)).toEqual([DEFAULT_LIST_NAME, 'Games']);
    expect(tickers(b, DEFAULT_LIST_NAME)).toEqual(['KXA-1', 'KXA-2']);
    expect(tickers(b, 'Games')).toEqual(['KXG-1', 'KXG-2']);
  });

  it('adding a market that is on the list already changes nothing; removing one that is not is an error', async () => {
    const s = open();
    await s.add(DEFAULT_LIST_NAME, 'KXA-1');
    const again = await s.add(DEFAULT_LIST_NAME, 'KXA-1');
    expect(tickers(again.lists, DEFAULT_LIST_NAME)).toEqual(['KXA-1']);
    await expect(s.remove(DEFAULT_LIST_NAME, 'KXNOPE-1')).rejects.toThrow('that market is not on the list');
    const removed = await s.remove(DEFAULT_LIST_NAME, 'KXA-1');
    expect(tickers(removed.lists, DEFAULT_LIST_NAME)).toEqual([]);
  });

  it('refuses what is not a usable name or market, and a list or market that does not exist (fixed phrases)', async () => {
    const s = open();
    for (const bad of ['', ' x', 'x ', 'a\nb', 'x'.repeat(61)]) await expect(s.create(bad)).rejects.toThrow('that is not a usable list name');
    await expect(s.create(DEFAULT_LIST_NAME)).rejects.toThrow('a list with that name exists');
    for (const bad of ['', 'a b', '../x', '-x', 'x'.repeat(101)]) await expect(s.add(DEFAULT_LIST_NAME, bad)).rejects.toThrow('that is not a market');
    await expect(s.add('Nope', 'KXA-1')).rejects.toThrow(new WatchlistError('no such list'));
    await expect(s.rename('Nope', 'X')).rejects.toThrow('no such list');
    await expect(s.delete('Nope')).rejects.toThrow('no such list');
    await expect(s.setRecord(DEFAULT_LIST_NAME, 'KXA-1', true)).rejects.toThrow('that market is not on the list');
  });

  it('renames and deletes lists; a rename onto an existing name is refused; the version before is kept as a backup', async () => {
    const s = open();
    await s.create('A');
    await s.create('B');
    await expect(s.rename('A', 'B')).rejects.toThrow('a list with that name exists');
    await expect(s.rename('A', ' bad')).rejects.toThrow('that is not a usable list name');
    await s.rename('A', 'Alpha');
    await s.delete('B');
    expect(names((await open().get()).lists)).toEqual([DEFAULT_LIST_NAME, 'Alpha']);
    const bak = JSON.parse(await readFile(file('watchlists.json.bak'), 'utf8'));
    expect(names(bak.lists)).toEqual([DEFAULT_LIST_NAME, 'Alpha', 'B']); // the version before the delete
  });

  it('shows and hides a list\'s chip: kept across a restart, absent when shown, and an unknown list is refused', async () => {
    const s = open();
    await s.create('A');
    expect((await s.get()).lists.every((l) => !('hidden' in l))).toBe(true);
    const hidden = await s.setVisible('A', false);
    expect(hidden.lists.map((l) => [l.name, l.hidden])).toEqual([[DEFAULT_LIST_NAME, undefined], ['A', true]]);
    expect((await open().get()).lists.find((l) => l.name === 'A')!.hidden).toBe(true);
    const shown = await s.setVisible('A', true);
    expect(shown.lists.some((l) => 'hidden' in l)).toBe(false);
    expect(JSON.parse(await readFile(file('watchlists.json'), 'utf8')).lists.some((l: { hidden?: unknown }) => 'hidden' in l)).toBe(false);
    await expect(s.setVisible('Nope', false)).rejects.toThrow('no such list');
  });

  it('reads only a hidden flag that is true; a hidden list keeps its markets and its flags', async () => {
    await writeFile(file('watchlists.json'), JSON.stringify({ version: 1, lists: [{ name: 'A', hidden: true, items: [{ ticker: 'KXA-1', record: true }] }, { name: 'B', hidden: 'yes', items: [] }, { name: 'C', hidden: false, items: [] }] }));
    const lists = (await open().get()).lists;
    expect(lists.map((l) => [l.name, l.hidden])).toEqual([['A', true], ['B', undefined], ['C', undefined]]);
    expect(lists[0]!.items).toEqual([{ ticker: 'KXA-1', record: true }]);
    expect((await open().get()).recorded).toEqual(['KXA-1']); // hiding a chip changes nothing about what is recorded
  });

  it('a rename refreshes the backup too (the version before the rename is kept)', async () => {
    const s = open();
    await s.create('A');
    await s.rename('A', 'Alpha');
    const bak = JSON.parse(await readFile(file('watchlists.json.bak'), 'utf8'));
    expect(names(bak.lists)).toEqual([DEFAULT_LIST_NAME, 'A']);
  });

  it('adding, removing and flagging markets refresh the backups at most once an hour (the version before is kept)', async () => {
    let t = 0;
    const s = new WatchlistStore({ dir: tmp.dir, readRetryMs: 1, now: () => t });
    await s.add(DEFAULT_LIST_NAME, 'KXA-1');
    await s.add(DEFAULT_LIST_NAME, 'KXA-2');
    await expect(readFile(file('watchlists.json.bak'), 'utf8')).rejects.toThrow(); // nothing to keep the first time, nor within the hour
    t += 61 * 60 * 1000;
    await s.add(DEFAULT_LIST_NAME, 'KXA-3');
    const bak = async () => tickers(JSON.parse(await readFile(file('watchlists.json.bak'), 'utf8')).lists, DEFAULT_LIST_NAME);
    expect(await bak()).toEqual(['KXA-1', 'KXA-2']);
    await s.remove(DEFAULT_LIST_NAME, 'KXA-3'); // within the hour of the last refresh
    await s.setRecord(DEFAULT_LIST_NAME, 'KXA-1', true);
    expect(await bak()).toEqual(['KXA-1', 'KXA-2']);
    t += 61 * 60 * 1000;
    await s.remove(DEFAULT_LIST_NAME, 'KXA-2');
    expect(await bak()).toEqual(['KXA-1', 'KXA-2']); // the version before this removal
  });

  it('a change that cannot be written leaves the backup refresh for the next change', async () => {
    let t = 0;
    const s = new WatchlistStore({ dir: tmp.dir, readRetryMs: 1, now: () => t });
    await s.add(DEFAULT_LIST_NAME, 'KXA-1');
    await s.add(DEFAULT_LIST_NAME, 'KXA-2');
    t += 61 * 60 * 1000;
    // the temporary file cannot be made (a folder is in its place): the change fails before any backup is rotated
    await mkdir(file('watchlists.json.tmp'));
    await expect(s.add(DEFAULT_LIST_NAME, 'KXA-3')).rejects.toThrow();
    await rm(file('watchlists.json.tmp'), { recursive: true });
    await s.add(DEFAULT_LIST_NAME, 'KXA-3'); // still due: the failed one did not use the hour up
    expect(tickers(JSON.parse(await readFile(file('watchlists.json.bak'), 'utf8')).lists, DEFAULT_LIST_NAME)).toEqual(['KXA-1', 'KXA-2']);
  });

  it('a change that changes nothing (a market already on the list, a flag already set) does not use up the hourly backup nor rotate the backups', async () => {
    let t = 0;
    const first = new WatchlistStore({ dir: tmp.dir, readRetryMs: 1, now: () => t });
    await first.add(DEFAULT_LIST_NAME, 'KXA-1');
    t += 61 * 60 * 1000;
    await first.add(DEFAULT_LIST_NAME, 'KXA-2'); // .bak is now the version with KXA-1 alone
    t += 61 * 60 * 1000;
    const s = new WatchlistStore({ dir: tmp.dir, readRetryMs: 1, now: () => t });
    await s.add(DEFAULT_LIST_NAME, 'KXA-2'); // already there
    await s.setRecord(DEFAULT_LIST_NAME, 'KXA-1', false); // already unflagged
    await expect(readFile(file('watchlists.json.bak2'), 'utf8')).rejects.toThrow(); // nothing was rotated
    await s.add(DEFAULT_LIST_NAME, 'KXA-3'); // a real change: the slot is still there
    expect(tickers(JSON.parse(await readFile(file('watchlists.json.bak'), 'utf8')).lists, DEFAULT_LIST_NAME)).toEqual(['KXA-1', 'KXA-2']);
  });

  it('a read waits for the changes asked for before it: it never returns one that is still being written and then fails', async () => {
    let writing!: () => void;
    const inWrite = new Promise<void>((r) => (writing = r));
    const s = new WatchlistStore({
      dir: tmp.dir,
      readRetryMs: 1,
      renameFile: async () => {
        writing();
        await new Promise((r) => setTimeout(r, 30));
        throw new Error('disk full');
      },
    });
    const failing = s.add(DEFAULT_LIST_NAME, 'KXA-1').catch(() => 'failed');
    await inWrite; // the change has been applied in memory and is being written (a signal, not a fixed time)
    const read = s.get();
    expect(await failing).toBe('failed');
    expect(tickers((await read).lists, DEFAULT_LIST_NAME)).toEqual([]);
  });

  it('holds at most MAX_WATCHLISTS lists and MAX_ITEMS_PER_LIST markets in one', async () => {
    const s = open();
    for (let i = 1; i < MAX_WATCHLISTS; i++) await s.create(`L${i}`); // the default list is the first
    await expect(s.create('one too many')).rejects.toThrow('too many lists');
    for (let i = 0; i < MAX_ITEMS_PER_LIST; i++) await s.add('L1', `KX-${i}`);
    await expect(s.add('L1', 'KX-extra')).rejects.toThrow('that list is full');
    expect(tickers((await s.get()).lists, 'L1')).toHaveLength(MAX_ITEMS_PER_LIST);
  }, 30_000); // about 220 writes, each flushed to disk: slow when other test runs share the disk
});

describe('the Record flag', () => {
  it('records the markets flagged in any list, once each, in list order', async () => {
    const s = open();
    await s.create('Games');
    await s.add(DEFAULT_LIST_NAME, 'KXA-1');
    await s.add('Games', 'KXG-1');
    await s.add('Games', 'KXA-1'); // the same market on two lists
    await s.setRecord('Games', 'KXG-1', true);
    await s.setRecord('Games', 'KXA-1', true);
    await s.setRecord(DEFAULT_LIST_NAME, 'KXA-1', true);
    expect((await s.get()).recorded).toEqual(['KXA-1', 'KXG-1']); // list order, and KXA-1 once
    await s.setRecord(DEFAULT_LIST_NAME, 'KXA-1', false);
    expect((await s.get()).recorded).toEqual(['KXG-1', 'KXA-1']); // still flagged on the other list
    await s.setRecord('Games', 'KXA-1', false);
    expect((await s.get()).recorded).toEqual(['KXG-1']);
  });

  it(`refuses a ${MAX_RECORDED + 1}th market (and undoes it), and allows another on a market that is flagged already`, async () => {
    const s = open();
    for (let i = 0; i <= MAX_RECORDED; i++) await s.add(DEFAULT_LIST_NAME, `KX-${i}`);
    for (let i = 0; i < MAX_RECORDED; i++) await s.setRecord(DEFAULT_LIST_NAME, `KX-${i}`, true);
    await expect(s.setRecord(DEFAULT_LIST_NAME, `KX-${MAX_RECORDED}`, true)).rejects.toThrow(`at most ${MAX_RECORDED} markets can be recorded`);
    const got = await s.get();
    expect(got.recorded).toHaveLength(MAX_RECORDED);
    expect(got.lists[0]!.items.find((i) => i.ticker === `KX-${MAX_RECORDED}`)!.record).toBe(false); // undone in memory too
    await s.setRecord(DEFAULT_LIST_NAME, 'KX-0', true); // setting a flag that is set changes nothing
    await s.setRecord(DEFAULT_LIST_NAME, 'KX-0', false); // and freeing one makes room
    await s.setRecord(DEFAULT_LIST_NAME, `KX-${MAX_RECORDED}`, true);
    expect((await s.get()).recorded).toHaveLength(MAX_RECORDED);
  });

  it('deleting a list takes its flags with it', async () => {
    const s = open();
    await s.create('Games');
    await s.add('Games', 'KXG-1');
    await s.setRecord('Games', 'KXG-1', true);
    expect((await s.get()).recorded).toEqual(['KXG-1']);
    expect((await s.delete('Games')).recorded).toEqual([]);
  });

  it('a hand-edited file with more than the limit flagged still records at most the limit', async () => {
    const items = Array.from({ length: MAX_RECORDED + 5 }, (_, i) => ({ ticker: `KX-${i}`, record: true }));
    await writeFile(file('watchlists.json'), JSON.stringify({ version: 1, lists: [{ name: 'Big', items }] }));
    expect((await open().get()).recorded).toHaveLength(MAX_RECORDED);
  });
});

describe('a file that is not as it should be', () => {
  it('treats an item that is not a market, is repeated or is of the wrong type as damage: kept as .bad, the backup used, the page told (nothing is dropped quietly)', async () => {
    const good = { version: 1, lists: [{ name: 'Backed', items: [{ ticker: 'KXOLD-1', record: true }] }] };
    const badItems: unknown[] = [{ ticker: '../x', record: true }, { ticker: 'KXA-1', record: false }, { ticker: 5 }, 'junk', null, ['KXA-1']];
    for (const bad of badItems) {
      await tmp.reset();
      const items = bad === badItems[1] ? [{ ticker: 'KXA-1', record: true }, bad] : [{ ticker: 'KXA-1', record: true }, bad, { ticker: 'KXB-1' }];
      await writeFile(file('watchlists.json'), JSON.stringify({ version: 1, lists: [{ name: 'L', items }] }));
      await writeFile(file('watchlists.json.bak'), JSON.stringify(good));
      const got = await open().get();
      expect(got.notice).toBe('restored-from-backup');
      expect(got.lists).toEqual(good.lists);
      expect(got.recorded).toEqual(['KXOLD-1']);
      expect((await readdir(tmp.dir)).some((f) => f.startsWith('watchlists.json.bad'))).toBe(true);
    }
    await tmp.reset();
    await writeFile(file('watchlists.json'), JSON.stringify({ version: 1, lists: [{ name: 'L', items: [{ ticker: 'KXA-1', record: true }, { ticker: '../x' }] }] }));
    const alone = await open().get(); // no backup at all
    expect(alone.notice).toBe('started-empty');
    expect(alone.lists).toEqual([{ name: DEFAULT_LIST_NAME, items: [] }]);
  });

  it('a main file that vanished leaves a backup that is used, and the page is told (it can be up to an hour behind)', async () => {
    const s = open();
    await s.create('A');
    await s.rename('A', 'Alpha'); // a rename refreshes the backups
    await rm(file('watchlists.json'));
    const got = await open().get();
    expect(got.notice).toBe('restored-from-backup');
    expect(names(got.lists)).toEqual([DEFAULT_LIST_NAME, 'A']);
  });

  it('a change that is written ends the news of a restore or an empty start (the next reads too); one that cannot be written does not', async () => {
    const s0 = open();
    await s0.create('A');
    await s0.rename('A', 'Alpha'); // a rename refreshes the backups
    await rm(file('watchlists.json'));
    const failing = new WatchlistStore({ dir: tmp.dir, readRetryMs: 1, renameFile: async (from) => { throw Object.assign(new Error('x'), { code: from.endsWith('.tmp') ? 'EACCES' : 'EIO' }); } });
    expect((await failing.get()).notice).toBe('restored-from-backup');
    await expect(failing.add(DEFAULT_LIST_NAME, 'KXA-1')).rejects.toThrow();
    expect((await failing.get()).notice).toBe('restored-from-backup'); // not written: still the news
    const s = open();
    expect((await s.get()).notice).toBe('restored-from-backup');
    expect((await s.add(DEFAULT_LIST_NAME, 'KXA-1')).notice).toBeUndefined();
    expect((await s.get()).notice).toBeUndefined();
    expect((await open().get()).notice).toBeUndefined(); // the main file is back
    await tmp.reset();
    await writeFile(file('watchlists.json'), '{not json');
    const e = open();
    expect((await e.get()).notice).toBe('started-empty');
    expect((await e.create('B')).notice).toBeUndefined();
    expect((await e.get()).notice).toBeUndefined();
  });

  it('a list rename, a visibility change and a list delete each end the news of a restore, in their result and in the next snapshot', async () => {
    const restored = async () => {
      await tmp.reset();
      const s0 = open();
      await s0.create('A');
      await s0.rename('A', 'Alpha'); // a rename refreshes the backups with the version that still has A
      await rm(file('watchlists.json'));
      const s = open();
      const got = await s.get();
      expect(got.notice).toBe('restored-from-backup');
      expect(names(got.lists)).toEqual([DEFAULT_LIST_NAME, 'A']);
      return s;
    };
    for (const change of [(s: WatchlistStore) => s.rename('A', 'B'), (s: WatchlistStore) => s.setVisible('A', false), (s: WatchlistStore) => s.delete('A')]) {
      const s = await restored();
      expect((await change(s)).notice).toBeUndefined();
      expect((await s.get()).notice).toBeUndefined();
    }
  });

  it('treats another version, a repeated list name or an unusable list name as damage: kept as .bad, the backups tried, the page told', async () => {
    for (const bad of [{ version: 2, lists: [] }, { version: 1, lists: [{ name: 'A', items: [] }, { name: 'A', items: [] }] }, { version: 1, lists: [{ name: ' A', items: [] }] }, { version: 1 }, []]) {
      await tmp.reset();
      await writeFile(file('watchlists.json'), JSON.stringify(bad));
      const got = await open().get();
      expect(got.notice).toBe('started-empty');
      expect(got.lists).toEqual([{ name: DEFAULT_LIST_NAME, items: [] }]);
      expect((await readdir(tmp.dir)).some((f) => f.startsWith('watchlists.json.bad'))).toBe(true);
    }
  });

  it('does not write over a file that cannot be read, and a change that cannot be written is undone', async () => {
    await mkdir(file('watchlists.json')); // reading a directory fails with something other than "no such file"
    const s = open();
    await expect(s.get()).rejects.toThrow('the saved watchlists could not be read');
    await expect(s.add(DEFAULT_LIST_NAME, 'KXA-1')).rejects.toThrow('could not be read');
    await rm(file('watchlists.json'), { recursive: true });
    await s.add(DEFAULT_LIST_NAME, 'KXA-1');
    await mkdir(file('watchlists.json.tmp')); // the next write cannot happen
    await expect(s.add(DEFAULT_LIST_NAME, 'KXA-2')).rejects.toThrow();
    expect(tickers((await s.get()).lists, DEFAULT_LIST_NAME)).toEqual(['KXA-1']);
  });
});

describe('list names', () => {
  it('are 1 to 60 printable characters with no padding', () => {
    expect(isListName('Games')).toBe(true);
    expect(isListName('Zürich – game 1')).toBe(true);
    for (const bad of ['', ' x', 'x ', 'a\nb', 'x'.repeat(61), 5, null, undefined]) expect(isListName(bad)).toBe(false);
  });
});
