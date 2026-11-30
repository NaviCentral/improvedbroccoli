import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { useTempDir } from '../test-support/temp-dir';
import { FollowedSeriesError, FollowedSeriesStore, MAX_FOLLOWED_SERIES } from './followed-series-store';

const tmp = useTempDir('improvedbroccoli-fs-');

const open = () => new FollowedSeriesStore({ dir: tmp.dir, readRetryMs: 1 });
const { file } = tmp;
const tickers = (s: { series: { seriesTicker: string }[] }) => s.series.map((x) => x.seriesTicker);

describe('the followed series', () => {
  it('a first start follows nothing and writes nothing', async () => {
    expect(await open().get()).toEqual({ series: [] });
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it('follows series, oldest first, and keeps them across a restart', async () => {
    const s = open();
    await s.set('KXB', true, 200);
    const after = await s.set('KXA', true, 100);
    expect(after.series).toEqual([
      { seriesTicker: 'KXA', followedAt: 100 },
      { seriesTicker: 'KXB', followedAt: 200 },
    ]);
    expect(await open().get()).toEqual(after);
  });

  it('following a series that is followed already keeps its first time, and the file is the same after it', async () => {
    const s = open();
    await s.set('KXA', true, 100);
    const before = await readFile(file('followed-series.json'), 'utf8');
    const again = await s.set('KXA', true, 999);
    expect(again.series).toEqual([{ seriesTicker: 'KXA', followedAt: 100 }]);
    // The store rewrites the file for every change it is asked for, so what counts is that the content is the same.
    expect(await readFile(file('followed-series.json'), 'utf8')).toBe(before);
    expect((await open().get()).series).toEqual([{ seriesTicker: 'KXA', followedAt: 100 }]);
  });

  it('unfollowing removes the entry, keeps the version before as a backup, and is a no-op for a series not followed', async () => {
    const s = open();
    await s.set('KXA', true, 100);
    await s.set('KXB', true, 200);
    expect(tickers(await s.set('KXNOPE', false, 300))).toEqual(['KXA', 'KXB']);
    expect(tickers(await s.set('KXA', false, 300))).toEqual(['KXB']);
    expect(tickers(await open().get())).toEqual(['KXB']);
    expect(JSON.parse(await readFile(file('followed-series.json.bak'), 'utf8')).series).toHaveLength(2);
    // following again starts a new follow: the time is the new one
    expect((await s.set('KXA', true, 400)).series.find((x) => x.seriesTicker === 'KXA')!.followedAt).toBe(400);
  });

  it('the limit is 200 series', () => {
    expect(MAX_FOLLOWED_SERIES).toBe(200);
  });

  it('refuses a follow beyond the limit, and the refused follow is not kept', async () => {
    // 199 followed series are put in the file by hand (200 serial writes would only make the test slow); the follows after are real.
    const seeded = Array.from({ length: MAX_FOLLOWED_SERIES - 1 }, (_, i) => ({ seriesTicker: `KXS${i}`, followedAt: 100 + i }));
    await writeFile(file('followed-series.json'), JSON.stringify({ version: 1, series: seeded }));
    const s = open();
    expect((await s.set(`KXS${MAX_FOLLOWED_SERIES - 1}`, true, 999)).series).toHaveLength(MAX_FOLLOWED_SERIES);
    await expect(s.set('KXONE-TOO-MANY', true, 999)).rejects.toThrow(new FollowedSeriesError(`at most ${MAX_FOLLOWED_SERIES} series can be followed`));
    const kept = await open().get();
    expect(kept.series).toHaveLength(MAX_FOLLOWED_SERIES);
    expect(tickers(kept)).not.toContain('KXONE-TOO-MANY');
    // a followed series can still be followed again at the limit, and one can be unfollowed to make room
    expect((await s.set('KXS0', true, 1)).series).toHaveLength(MAX_FOLLOWED_SERIES);
    await s.set('KXS0', false, 1);
    expect((await s.set('KXONE-TOO-MANY', true, 999)).series).toHaveLength(MAX_FOLLOWED_SERIES);
  });

  it('refuses what is not a series or a time (fixed phrases)', async () => {
    const s = open();
    for (const bad of ['', 'a b', '../x', '-x', 'x'.repeat(101)]) await expect(s.set(bad, true, 100)).rejects.toThrow('that is not a series');
    for (const bad of [-1, 1.5, Number.NaN, 4_102_444_801]) await expect(s.set('KXA', true, bad)).rejects.toThrow('that is not a usable time');
    expect((await s.get()).series).toEqual([]);
  });

  it('tells its listeners of a change that was written, and not of one that changed nothing or failed', async () => {
    const s = open();
    const heard: string[][] = [];
    const stop = s.onChange((series) => heard.push(series.map((x) => x.seriesTicker)));
    await s.set('KXA', true, 100);
    await s.set('KXA', true, 200); // already followed
    await s.set('KXNOPE', false, 200); // not followed
    await expect(s.set('bad ticker', true, 200)).rejects.toThrow();
    await s.set('KXB', true, 300);
    await s.set('KXA', false, 400);
    expect(heard).toEqual([['KXA'], ['KXA', 'KXB'], ['KXB']]);
    stop();
    await s.set('KXC', true, 500);
    expect(heard).toHaveLength(3);
  });

  it('keeps going when a listener throws', async () => {
    const s = open();
    s.onChange(() => {
      throw new Error('listener broke');
    });
    const heard: number[] = [];
    s.onChange((series) => heard.push(series.length));
    expect((await s.set('KXA', true, 100)).series).toHaveLength(1);
    expect(heard).toEqual([1]);
  });

  it('a follow refreshes the backups too, so a file only ever followed into has one to restore, and what a listener throws is logged as a fixed phrase', async () => {
    const lines: string[] = [];
    const s = new FollowedSeriesStore({ dir: tmp.dir, readRetryMs: 1, log: (l) => lines.push(l) });
    s.onChange(() => {
      throw new Error('secret text');
    });
    await s.set('KXA', true, 100);
    await s.set('KXB', true, 200);
    // The first follow has no earlier file to keep; the second keeps the first's.
    expect(JSON.parse(await readFile(file('followed-series.json.bak'), 'utf8')).series).toEqual([{ seriesTicker: 'KXA', followedAt: 100 }]);
    expect(lines).toEqual(['followed series: a listener failed', 'followed series: a listener failed']);
  });

  it('a follow or an unfollow that changes nothing does not rotate the backups', async () => {
    const s = open();
    await s.set('KXA', true, 100);
    await s.set('KXB', true, 200); // the backup is now the file with KXA only
    const backed = async () => JSON.parse(await readFile(file('followed-series.json.bak'), 'utf8')).series.length;
    expect(await backed()).toBe(1);
    await s.set('KXA', true, 300); // already followed
    expect(await backed()).toBe(1);
    await s.set('KXNOPE', false, 300); // not followed
    expect(await backed()).toBe(1);
  });

  it('what a listener or a caller is given is a copy: changing it changes nothing in the store', async () => {
    const s = open();
    s.onChange((series) => {
      for (const x of series) x.followedAt = 1;
      series.length = 0;
    });
    const got = await s.set('KXA', true, 100);
    expect(got.series).toEqual([{ seriesTicker: 'KXA', followedAt: 100 }]);
    got.series[0]!.followedAt = 2;
    expect((await s.get()).series).toEqual([{ seriesTicker: 'KXA', followedAt: 100 }]);
    const again = await s.get();
    again.series[0]!.followedAt = 3;
    expect((await s.get()).series).toEqual([{ seriesTicker: 'KXA', followedAt: 100 }]);
  });

  it('a listener added while the listeners are being told is not told of that change', async () => {
    const s = open();
    const late: number[] = [];
    s.onChange(() => {
      s.onChange(() => late.push(1));
    });
    await s.set('KXA', true, 100);
    expect(late).toEqual([]);
  });

  it('series followed in the same second come in ticker order', async () => {
    const s = open();
    await s.set('KXB', true, 100);
    await s.set('KXA', true, 100);
    await s.set('KXC', true, 100);
    expect(tickers(await s.get())).toEqual(['KXA', 'KXB', 'KXC']);
  });

  it('an entry of a hand-edited file keeps its two fields and drops any other', async () => {
    await writeFile(file('followed-series.json'), JSON.stringify({ version: 1, series: [{ seriesTicker: 'KXA', followedAt: 100, extra: 'x' }] }));
    expect((await open().get()).series).toEqual([{ seriesTicker: 'KXA', followedAt: 100 }]);
  });

  it('does not tell a listener of a change whose write failed, and undoes it', async () => {
    const failing = new FollowedSeriesStore({
      dir: tmp.dir,
      readRetryMs: 1,
      renameFile: async () => {
        throw new Error('disk full');
      },
    });
    const heard: number[] = [];
    failing.onChange((series) => heard.push(series.length));
    await expect(failing.set('KXA', true, 100)).rejects.toThrow('disk full');
    expect(heard).toEqual([]);
    expect((await failing.get()).series).toEqual([]);
  });

  describe('a damaged file', () => {
    const good = (series: unknown[]) => JSON.stringify({ version: 1, series });

    it('is set aside and the backup used, with a notice', async () => {
      await writeFile(file('followed-series.json'), '{ not json');
      await writeFile(file('followed-series.json.bak'), good([{ seriesTicker: 'KXA', followedAt: 100 }]));
      const lines: string[] = [];
      const s = new FollowedSeriesStore({ dir: tmp.dir, readRetryMs: 1, log: (l) => lines.push(l) });
      expect(await s.get()).toEqual({ series: [{ seriesTicker: 'KXA', followedAt: 100 }], notice: 'restored-from-backup' });
      expect(await readFile(file('followed-series.json.bad'), 'utf8')).toBe('{ not json');
      expect(lines.length).toBeGreaterThan(0);
    });

    it('a deleted main file with a backup beside it is restored from the backup, with a notice', async () => {
      await writeFile(file('followed-series.json.bak'), good([{ seriesTicker: 'KXA', followedAt: 100 }]));
      const lines: string[] = [];
      const s = new FollowedSeriesStore({ dir: tmp.dir, readRetryMs: 1, log: (l) => lines.push(l) });
      expect(await s.get()).toEqual({ series: [{ seriesTicker: 'KXA', followedAt: 100 }], notice: 'restored-from-backup' });
      expect(lines.some((l) => l.includes('the file is gone'))).toBe(true);
    });

    it('a file only ever followed into still has a backup: delete the main file, and the earlier list comes back with a notice', async () => {
      const s = open();
      await s.set('KXA', true, 100);
      await s.set('KXB', true, 200);
      await rm(file('followed-series.json'));
      expect(await open().get()).toEqual({ series: [{ seriesTicker: 'KXA', followedAt: 100 }], notice: 'restored-from-backup' });
    });

    it('a deleted main file with no backup is a first start: nothing followed, no notice', async () => {
      expect(await open().get()).toEqual({ series: [] });
    });

    it('with no backup starts empty, with a notice, and the next follow works', async () => {
      await writeFile(file('followed-series.json'), 'garbage');
      const s = open();
      expect(await s.get()).toEqual({ series: [], notice: 'started-empty' });
      expect((await s.set('KXA', true, 100)).series).toEqual([{ seriesTicker: 'KXA', followedAt: 100 }]);
      expect(await readFile(file('followed-series.json.bad'), 'utf8')).toBe('garbage');
    });

    it.each([
      ['another version', JSON.stringify({ version: 2, series: [] })],
      ['no list', JSON.stringify({ version: 1 })],
      ['a bad ticker', good([{ seriesTicker: 'a b', followedAt: 100 }])],
      ['a missing time', good([{ seriesTicker: 'KXA' }])],
      ['a time that is not whole', good([{ seriesTicker: 'KXA', followedAt: 1.5 }])],
      ['a time that is a string', good([{ seriesTicker: 'KXA', followedAt: '100' }])],
      ['a negative time', good([{ seriesTicker: 'KXA', followedAt: -5 }])],
      ['a series twice', good([{ seriesTicker: 'KXA', followedAt: 100 }, { seriesTicker: 'KXA', followedAt: 200 }])],
      ['an entry that is not an object', good([{ seriesTicker: 'KXA', followedAt: 100 }, 'KXB'])],
      ['an entry that is null', good([{ seriesTicker: 'KXA', followedAt: 100 }, null])],
      ['a series that is a number', good([{ seriesTicker: 5, followedAt: 100 }])],
      ['a file that is null', 'null'],
      ['more series than the limit', good(Array.from({ length: MAX_FOLLOWED_SERIES + 1 }, (_, i) => ({ seriesTicker: `KXS${i}`, followedAt: i })))],
    ])('is not accepted with %s: one bad entry sets the whole file aside', async (_name, text) => {
      await writeFile(file('followed-series.json'), text);
      expect(await open().get()).toEqual({ series: [], notice: 'started-empty' });
      expect(await readFile(file('followed-series.json.bad'), 'utf8')).toBe(text);
    });

    it('reads a file at the limit', async () => {
      const series = Array.from({ length: MAX_FOLLOWED_SERIES }, (_, i) => ({ seriesTicker: `KXS${i}`, followedAt: i }));
      await writeFile(file('followed-series.json'), good(series));
      const got = await open().get();
      expect(got.series).toHaveLength(MAX_FOLLOWED_SERIES);
      expect(got.notice).toBeUndefined();
    });

    it('does not mistake an unreadable file for a damaged one: it refuses, and writes nothing', async () => {
      // A directory in the file's place cannot be read as text (not "no such file"), so the store must not start empty over it.
      const { mkdir } = await import('node:fs/promises');
      await mkdir(file('followed-series.json'));
      const s = open();
      await expect(s.get()).rejects.toThrow('the saved followed series could not be read');
      await expect(s.set('KXA', true, 100)).rejects.toThrow('the saved followed series could not be read');
    });
  });

  it('shows the series oldest first even when a hand-edited file has them in another order', async () => {
    await writeFile(file('followed-series.json'), JSON.stringify({ version: 1, series: [{ seriesTicker: 'KXB', followedAt: 200 }, { seriesTicker: 'KXA', followedAt: 100 }] }));
    expect(tickers(await open().get())).toEqual(['KXA', 'KXB']);
  });
});
