import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { DEFAULT_SETTINGS, type AppSettings } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import { useTempDir } from './test-support/temp-dir';
import { SettingsError, SettingsStore } from './settings-store';

// The backup copies go through this wrapper: a test can hold the first copy that makes `.bak` (to queue a second save meanwhile), or make it fail.
const copyHook = vi.hoisted(() => ({
  hold: undefined as { entered: () => void; release: Promise<void> } | undefined,
  failWith: undefined as string | undefined,
}));
vi.mock('node:fs/promises', async (orig) => {
  const actual = await orig<typeof import('node:fs/promises')>();
  return {
    ...actual,
    copyFile: async (from: string, to: string, ...rest: unknown[]) => {
      if (/settings\.json\.bak(\.tmp)?$/.test(String(to)) && (await actual.access(from).then(() => true, () => false))) { // not the rotation's copy of a main file that is not there yet
        if (copyHook.failWith) throw Object.assign(new Error('copy failed'), { code: copyHook.failWith });
        const hold = copyHook.hold;
        if (hold) {
          copyHook.hold = undefined; // only the first copy
          hold.entered();
          await hold.release;
        }
      }
      return (actual.copyFile as (...a: unknown[]) => Promise<void>)(from, to, ...rest);
    },
  };
});

const tmp = useTempDir('improvedbroccoli-settings-');
const open = () => new SettingsStore({ dir: tmp.dir, readRetryMs: 1 });
const { file } = tmp;
const changed: AppSettings = { snapshotIntervalSec: 30, tradesDays: 90, snapshotFullDays: 7, snapshotThinDays: 60, renderer: 'always', upDownColors: 'blue-orange', bankroll: 5_000_000_000, kellyFraction: 0.5, spreadThreshold: 500, referenceSize: 1000, interestRate: 0.05, gridColumns: ['price', 'value'], valueAgainst: 'mine', replaceDefault: 'new', alertSounds: false };

describe('the settings', () => {
  it('a first start has the defaults and writes nothing until something changes', async () => {
    expect(await open().get()).toEqual({ settings: DEFAULT_SETTINGS });
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it('keeps what is saved across a restart', async () => {
    const saved = await open().save(changed);
    expect(saved.settings).toEqual(changed);
    expect((await open().get()).settings).toEqual(changed);
  });

  it('reads a file saved before the up and down colors existed with green and red: not damage, so nothing is set aside or held', async () => {
    const older: Record<string, unknown> = { ...changed };
    delete older.upDownColors;
    await writeFile(file('settings.json'), JSON.stringify({ version: 1, settings: older }));
    expect(await open().get()).toEqual({ settings: { ...changed, upDownColors: 'green-red' } }); // no notice: the clean-up is not held
    expect(await readdir(tmp.dir)).toEqual(['settings.json']); // no .bad file
    await open().save(changed);
    expect(JSON.parse(await readFile(file('settings.json'), 'utf8')).settings.upDownColors).toBe('blue-orange'); // the next save writes them
  });

  it('reads a file saved before the value settings existed with their defaults: not damage, so nothing is set aside or held', async () => {
    const older: Record<string, unknown> = { ...changed };
    for (const key of ['bankroll', 'kellyFraction', 'spreadThreshold', 'referenceSize', 'interestRate']) delete older[key];
    await writeFile(file('settings.json'), JSON.stringify({ version: 1, settings: older }));
    expect(await open().get()).toEqual({ settings: { ...changed, bankroll: null, kellyFraction: 0.25, spreadThreshold: 1000, referenceSize: 100, interestRate: 0.035 } });
    expect(await readdir(tmp.dir)).toEqual(['settings.json']);
    await open().save(changed);
    expect(JSON.parse(await readFile(file('settings.json'), 'utf8')).settings.kellyFraction).toBe(0.5); // the next save writes them
  });

  it('reads a file saved before the page settings existed with their defaults: not damage, so nothing is set aside or held', async () => {
    const older: Record<string, unknown> = { ...changed };
    for (const key of ['gridColumns', 'valueAgainst', 'replaceDefault', 'alertSounds']) delete older[key];
    await writeFile(file('settings.json'), JSON.stringify({ version: 1, settings: older }));
    expect(await open().get()).toEqual({ settings: { ...changed, gridColumns: null, valueAgainst: 'fair', replaceDefault: 'replace', alertSounds: true } });
    expect(await readdir(tmp.dir)).toEqual(['settings.json']);
    await open().save(changed);
    expect(JSON.parse(await readFile(file('settings.json'), 'utf8')).settings.gridColumns).toEqual(['price', 'value']); // the next save writes them
  });

  it('keeps the page settings through a save and a read, and refuses unusable ones', async () => {
    const s = open();
    await s.save({ ...changed, gridColumns: null, alertSounds: true });
    expect((await open().get()).settings).toMatchObject({ gridColumns: null, alertSounds: true });
    for (const bad of [{ gridColumns: ['a', 'a'] }, { valueAgainst: 'x' as never }, { replaceDefault: 'x' as never }, { alertSounds: 'no' as never }]) {
      await expect(s.save({ ...changed, ...bad })).rejects.toThrow('those settings are not usable');
    }
  });

  it('a snapshot shares no list with the store: changing the one it gave changes nothing', async () => {
    const s = open();
    await s.save(changed);
    (await s.get()).settings.gridColumns?.push('x');
    expect((await s.get()).settings.gridColumns).toEqual(['price', 'value']);
  });

  it('keeps a typed bankroll and the null of "use the portfolio value" through a save and a read', async () => {
    const s = open();
    await s.save({ ...changed, bankroll: null });
    expect((await open().get()).settings.bankroll).toBeNull();
    await s.save(changed);
    expect((await open().get()).settings.bankroll).toBe(5_000_000_000);
  });

  it('treats value settings that are there but out of range or of the wrong type as damage: the file is set aside and the backup is used', async () => {
    const s = open();
    await s.save(changed);
    await s.save({ ...changed, snapshotIntervalSec: 45 });
    for (const bad of [{ bankroll: 5 }, { bankroll: '5000000000' }, { kellyFraction: 1.5 }, { kellyFraction: 'x' }, { spreadThreshold: 99 }, { referenceSize: 99 }, { interestRate: -0.01 }, { interestRate: 0.5 }, { interestRate: 'x' }]) {
      await writeFile(file('settings.json'), JSON.stringify({ version: 1, settings: { ...changed, ...bad } }));
      expect((await open().get()).notice).toBe('restored-from-backup');
      await open().save(changed); // the owner saves again: the notice ends
    }
    expect((await readdir(tmp.dir)).some((f) => f.startsWith('settings.json.bad'))).toBe(true);
  });

  it('refuses a save whose value settings are not usable, keeping the old set', async () => {
    const s = open();
    await s.save(changed);
    for (const bad of [{ bankroll: 0 }, { kellyFraction: 0 }, { kellyFraction: 2 }, { spreadThreshold: 50 }, { spreadThreshold: 5001 }, { referenceSize: 100_001 }, { referenceSize: 1.5 }, { interestRate: 0.21 }]) {
      await expect(s.save({ ...changed, ...bad })).rejects.toThrow('those settings are not usable');
    }
    expect((await open().get()).settings).toEqual(changed);
  });

  it('refuses a set that is not usable with a fixed phrase, and keeps the old one', async () => {
    const s = open();
    await s.save(changed);
    await expect(s.save({ ...changed, snapshotIntervalSec: 5 })).rejects.toThrow(new SettingsError('those settings are not usable'));
    await expect(s.save({ ...changed, snapshotFullDays: 30, snapshotThinDays: 20 })).rejects.toThrow('those settings are not usable');
    await expect(s.save({ ...changed, renderer: 'x' as never })).rejects.toThrow('those settings are not usable');
    await expect(s.save({ ...changed, upDownColors: 'x' as never })).rejects.toThrow('those settings are not usable');
    expect((await s.get()).settings).toEqual(changed);
    expect((await open().get()).settings).toEqual(changed);
  });

  it('only the fields it knows are kept', async () => {
    const s = open();
    await s.save({ ...changed, extra: 'x' } as AppSettings);
    const text = JSON.parse(await readFile(file('settings.json'), 'utf8'));
    expect(Object.keys(text.settings).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
  });

  it('each save keeps the version before it as a backup', async () => {
    const s = open();
    await s.save(changed);
    await s.save({ ...changed, snapshotIntervalSec: 45 });
    const bak = JSON.parse(await readFile(file('settings.json.bak'), 'utf8'));
    expect(bak.settings.snapshotIntervalSec).toBe(30);
    // And every later save: the first save's own copy holds 30 too, so only a third save shows the backups move on.
    await s.save({ ...changed, snapshotIntervalSec: 20 });
    expect(JSON.parse(await readFile(file('settings.json.bak'), 'utf8')).settings.snapshotIntervalSec).toBe(45);
  });

  it("a second save queued while the first save's backup copy is in progress waits for it: .bak holds the version before the last save", async () => {
    const v = (n: number): AppSettings => ({ ...changed, snapshotIntervalSec: n });
    let entered!: () => void;
    const copyStarted = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    copyHook.hold = { entered, release: new Promise<void>((r) => { release = r; }) };
    try {
      const s = open();
      const first = s.save(v(30));
      await copyStarted; // the first save's main file is written and its .bak copy is held
      const second = s.save(v(45)); // queued meanwhile
      await new Promise((r) => setTimeout(r, 30));
      expect(JSON.parse(await readFile(file('settings.json'), 'utf8')).settings.snapshotIntervalSec).toBe(30); // the second has not started writing
      release();
      await Promise.all([first, second]);
      expect(JSON.parse(await readFile(file('settings.json.bak'), 'utf8')).settings.snapshotIntervalSec).toBe(30);
      expect(JSON.parse(await readFile(file('settings.json'), 'utf8')).settings.snapshotIntervalSec).toBe(45);
    } finally {
      copyHook.hold = undefined;
    }
    await rm(file('settings.json'));
    await rm(file('settings.json.bak'));
    await rm(file('settings.json.bak2')).catch(() => undefined);
    const t = open(); // a first save into an empty folder again, with two more asked at once: .bak is the version before the last
    await Promise.all([t.save(v(20)), t.save(v(25)), t.save(v(35))]);
    expect(JSON.parse(await readFile(file('settings.json.bak'), 'utf8')).settings.snapshotIntervalSec).toBe(25);
  });

  it('a first-save backup that cannot be made is logged (a fixed phrase, no path) and the save still succeeds', async () => {
    const lines: string[] = [];
    copyHook.failWith = 'EACCES';
    try {
      const saved = await new SettingsStore({ dir: tmp.dir, readRetryMs: 1, log: (l) => lines.push(l) }).save(changed);
      expect(saved.settings).toEqual(changed);
    } finally {
      copyHook.failWith = undefined;
    }
    expect(lines).toEqual(['settings: the backup copy could not be made']);
    expect(lines.join('|')).not.toContain(tmp.dir);
    expect((await open().get()).settings).toEqual(changed);
  });

  it('a file with a setting that is not usable is damage: kept as .bad, the backup used, the page told', async () => {
    const s = open();
    await s.save(changed);
    await s.save({ ...changed, snapshotIntervalSec: 45 });
    await writeFile(file('settings.json'), JSON.stringify({ version: 1, settings: { ...changed, snapshotIntervalSec: 5 } }));
    const again = await open().get();
    expect(again).toEqual({ settings: changed, notice: 'restored-from-backup' });
    expect((await readdir(tmp.dir)).some((f) => f.startsWith('settings.json.bad'))).toBe(true);
  });

  it('a save by the owner ends the news of a damaged file', async () => {
    await writeFile(file('settings.json'), '{not json');
    const s = open();
    expect((await s.get()).notice).toBe('started-empty');
    expect((await s.save(changed)).notice).toBeUndefined();
    expect(await s.get()).toEqual({ settings: changed });
  });

  it('a save that cannot be written does not end the news of settings restored from a backup either', async () => {
    const s = open();
    await s.save(changed);
    await s.save({ ...changed, snapshotIntervalSec: 45 });
    await writeFile(file('settings.json'), JSON.stringify({ version: 1, settings: { ...changed, snapshotIntervalSec: 5 } })); // damaged: a setting out of range
    const failing = new SettingsStore({ dir: tmp.dir, readRetryMs: 1, renameFile: async (from, to) => { if (from.endsWith('.tmp')) throw new Error('disk full'); await (await import('node:fs/promises')).rename(from, to); } });
    expect((await failing.get()).notice).toBe('restored-from-backup');
    await expect(failing.save({ ...changed, snapshotIntervalSec: 20 })).rejects.toThrow();
    expect((await failing.get()).notice).toBe('restored-from-backup'); // the main file is not the owner's yet: the clean-up keeps waiting
  });

  it('a file that was lost stays lost at the next start (the main file is gone, a .bad file is beside it), until the owner saves', async () => {
    await writeFile(file('settings.json'), '{not json'); // damaged, and there is no backup (a hand-made file: a first save leaves one)
    expect(await open().get()).toEqual({ settings: DEFAULT_SETTINGS, notice: 'started-empty' }); // the first start after the damage
    // the owner does nothing and improvedbroccoli is started again: the main file is absent now, and the defaults must not look like their choice
    const second = await open().get();
    expect(second).toEqual({ settings: DEFAULT_SETTINGS, notice: 'started-empty' });
    expect(await open().get()).toEqual({ settings: DEFAULT_SETTINGS, notice: 'started-empty' });
    expect((await open().save(changed)).notice).toBeUndefined(); // the owner saves: settled
    expect(await open().get()).toEqual({ settings: changed });
  });

  it('the first save leaves a backup too (the same version), so a file that vanishes after one save is held, not taken for a first start', async () => {
    await open().save(changed);
    expect(JSON.parse(await readFile(file('settings.json.bak'), 'utf8')).settings).toEqual(changed);
    await rm(file('settings.json'));
    const again = await open().get();
    expect(again).toEqual({ settings: changed, notice: 'restored-from-backup' });
    expect((await open().save(changed)).notice).toBeUndefined();
  });

  it('a save is on the queue the moment it is asked for: a read or a flush asked for right after it waits for it', async () => {
    const s = open();
    await s.get();
    const saving = s.save(changed);
    expect((await s.get()).settings).toEqual(changed);
    void s.save({ ...changed, snapshotIntervalSec: 45 });
    await s.flush();
    expect(JSON.parse(await readFile(file('settings.json'), 'utf8')).settings.snapshotIntervalSec).toBe(45);
    await saving;
  });

  it('a save asked for before any read, over a damaged file with no backups, still leaves a backup once the file is set aside', async () => {
    await writeFile(file('settings.json'), '{not json');
    await open().save(changed);
    expect(JSON.parse(await readFile(file('settings.json.bak'), 'utf8')).settings).toEqual(changed);
  });

  it('a first save that fails is not the one that makes the backup: the next save that is written does', async () => {
    let fail = true;
    const s = new SettingsStore({ dir: tmp.dir, readRetryMs: 1, renameFile: async (from, to) => { if (fail && from.endsWith('settings.json.tmp')) throw new Error('disk full'); await (await import('node:fs/promises')).rename(from, to); } });
    await expect(s.save({ ...changed, snapshotIntervalSec: 45 })).rejects.toThrow();
    fail = false;
    await s.save(changed);
    expect(JSON.parse(await readFile(file('settings.json.bak'), 'utf8')).settings).toEqual(changed);
  });

  it('a save that fails copies nothing: a hand-made file with no backup gets none, and a damaged file that could not be set aside never becomes one', async () => {
    await writeFile(file('settings.json'), JSON.stringify({ version: 1, settings: { ...changed, snapshotIntervalSec: 45 } }));
    await expect(open().save({ ...changed, snapshotIntervalSec: 5 })).rejects.toThrow('those settings are not usable');
    expect(await readdir(tmp.dir)).toEqual(['settings.json']);
    await writeFile(file('settings.json'), '{not json');
    const stuck = new SettingsStore({ dir: tmp.dir, readRetryMs: 1, renameFile: async (from, to) => { if (to.includes('.bad')) throw Object.assign(new Error('in use'), { code: 'EBUSY' }); await (await import('node:fs/promises')).rename(from, to); } });
    await expect(stuck.save(changed)).rejects.toThrow();
    expect(await readdir(tmp.dir)).toEqual(['settings.json']);
  });

  it("the first save's backup copy is next on the queue, before a save asked for in the same turn, which then rotates it into .bak2", async () => {
    const s = open();
    await Promise.all([s.save(changed), s.save({ ...changed, snapshotIntervalSec: 45 })]);
    expect(JSON.parse(await readFile(file('settings.json.bak2'), 'utf8')).settings).toEqual(changed);
    expect(JSON.parse(await readFile(file('settings.json.bak'), 'utf8')).settings).toEqual(changed);
    expect(JSON.parse(await readFile(file('settings.json'), 'utf8')).settings.snapshotIntervalSec).toBe(45);
  });

  it('a save over a file that is there leaves the version before it as the backup, not a copy of itself', async () => {
    await writeFile(file('settings.json'), JSON.stringify({ version: 1, settings: { ...changed, snapshotIntervalSec: 45 } }));
    await open().save(changed);
    expect(JSON.parse(await readFile(file('settings.json.bak'), 'utf8')).settings.snapshotIntervalSec).toBe(45);
  });

  it('a listing of the folder that fails (not "no such folder") fails the read: nothing is applied and the clean-up waits', async () => {
    const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
    const s = new SettingsStore({ dir: tmp.dir, readRetryMs: 1, listFolder: async () => { throw busy; } });
    await expect(s.get()).rejects.toThrow('the saved settings could not be read');
    const gone = new SettingsStore({ dir: tmp.dir, readRetryMs: 1, listFolder: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } });
    expect(await gone.get()).toEqual({ settings: DEFAULT_SETTINGS }); // no folder at all: a first start
  });

  it('a first start, with no file and nothing set aside, is not lost: the defaults, no notice', async () => {
    expect(await open().get()).toEqual({ settings: DEFAULT_SETTINGS });
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it('a file that vanished (quarantined, deleted) leaves only a backup, which is the version before the last save: held like a restored one, until the owner saves', async () => {
    const s = open();
    await s.save(changed);
    await s.save({ ...changed, snapshotIntervalSec: 45 }); // .bak holds the first
    await rm(file('settings.json'));
    const again = await open().get();
    expect(again.notice).toBe('restored-from-backup');
    expect(again.settings).toEqual(changed); // the backup's, not the latest
    expect((await open().get()).notice).toBe('restored-from-backup'); // and at every start
    expect((await open().save(changed)).notice).toBeUndefined(); // the owner's save settles it
    expect((await open().get()).notice).toBeUndefined();
  });

  it('a main file that is gone is told by the read itself: said in the log, with no need to look at the folder', async () => {
    const s = open();
    await s.save(changed);
    await s.save({ ...changed, snapshotIntervalSec: 45 });
    await rm(file('settings.json'));
    const logs: string[] = [];
    const eio = Object.assign(new Error('x'), { code: 'EIO' });
    const again = new SettingsStore({ dir: tmp.dir, readRetryMs: 1, log: (l) => logs.push(l), listFolder: async () => { throw eio; } });
    expect(await again.get()).toEqual({ settings: changed, notice: 'restored-from-backup' });
    expect(logs.join('|')).toContain('the file is gone; restored from the backup');
  });

  it('a backup alone with nothing else is also a lost file (and a plain .bak file does not make a first start lost when the main file is there)', async () => {
    await open().save(changed);
    await open().save({ ...changed, snapshotIntervalSec: 45 });
    expect((await open().get()).notice).toBeUndefined(); // the main file is there
    await rm(file('settings.json'));
    await rm(file('settings.json.bak2')).catch(() => undefined);
    expect((await open().get()).notice).toBe('restored-from-backup');
  });

  it('a file that vanished leaving only backups that cannot be read is held too: the defaults are not the owner\'s choice', async () => {
    await open().save(changed);
    await open().save({ ...changed, snapshotIntervalSec: 45 });
    await rm(file('settings.json'));
    for (const name of await readdir(tmp.dir)) await writeFile(file(name), '{not json');
    const again = await open().get();
    expect(again.settings).toEqual(DEFAULT_SETTINGS);
    expect(again.notice).not.toBeUndefined(); // held, so the clean-up waits, until the owner saves
  });

  it('a file that was lost and then saved again is not lost, though the old .bad file is still there', async () => {
    await writeFile(file('settings.json'), '{not json');
    await open().get();
    await open().save(changed);
    expect((await readdir(tmp.dir)).some((f) => f.startsWith('settings.json.bad'))).toBe(true);
    expect(await open().get()).toEqual({ settings: changed });
  });

  it('a save that cannot be written does not end it', async () => {
    await writeFile(file('settings.json'), '{not json');
    const s = new SettingsStore({ dir: tmp.dir, readRetryMs: 1, renameFile: async (from, to) => { if (from.endsWith('.tmp')) throw new Error('disk full'); await (await import('node:fs/promises')).rename(from, to); } });
    await s.get();
    await expect(s.save(changed)).rejects.toThrow();
    expect((await s.get()).notice).toBe('started-empty');
  });

  it('a damaged file with no backup starts from the defaults and says so; another version is damage too', async () => {
    await writeFile(file('settings.json'), '{not json');
    expect(await open().get()).toEqual({ settings: DEFAULT_SETTINGS, notice: 'started-empty' });
    await rm(file('settings.json.bad'));
    await writeFile(file('settings.json'), JSON.stringify({ version: 2, settings: changed }));
    expect((await open().get()).notice).toBe('started-empty');
  });
});
