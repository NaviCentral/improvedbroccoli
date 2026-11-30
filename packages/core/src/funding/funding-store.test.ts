import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { rename } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { useTempDir } from '../test-support/temp-dir';
import { FundingStore, FundingStoreError, type NewMoveEntry } from './funding-store';
import { JOURNAL_KEEP_MS } from './limits';

const tmp = useTempDir('improvedbroccoli-funding-');
const { file } = tmp;

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 10, 23, 15, 0, 0);
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const D = 1_000_000;

let counter = 0;
const entry = (over: Partial<NewMoveEntry> = {}): NewMoveEntry => ({
  clientTransferId: `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`,
  from: 0,
  to: 2,
  amountMicro: 10 * D,
  localDate: '2026-11-23',
  requestedAtMs: T0,
  why: 'order',
  ...over,
});

const open = (over: { now?: () => number; localDate?: (ms: number) => string; renameFile?: (a: string, b: string) => Promise<void>; log?: (l: string) => void } = {}) =>
  new FundingStore({ dir: tmp.dir, readRetryMs: 1, writeRetryPausesMs: [1], now: () => T0, localDate: () => '2026-11-23', ...over });
const onDisk = async () => JSON.parse(await readFile(file('journal.json'), 'utf8')) as { entries: { clientTransferId: string; state: string }[]; latestDate?: string };
const failingRename = async () => {
  throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
};

describe('the funding journal', () => {
  it('a first start is empty, counts nothing and writes nothing', async () => {
    const s = open();
    expect(await s.entries()).toEqual([]);
    expect(await s.todayMovedMicro('2026-11-23')).toBe(0);
    expect(await s.unresolved()).toEqual([]);
    expect(await s.restoreNotice()).toBeUndefined();
    expect(await s.movesBlocked('2026-11-23')).toBe(false);
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it('an append resolves only once the entry is on disk (flush before resolve)', async () => {
    let open_!: () => void;
    const gate = new Promise<void>((r) => (open_ = r));
    let renames = 0;
    const s = open({
      renameFile: async (a, b) => {
        renames++;
        await gate;
        await rename(a, b);
      },
    });
    const e = entry();
    let resolved = false;
    const p = s.append(e).then((x) => {
      resolved = true;
      return x;
    });
    // The write reaches its rename however slow the disk: a fixed 50 ms wait missed it on CI's runner (2026-11-27)...
    await vi.waitFor(() => expect(renames).toBe(1), { timeout: 5_000 });
    expect(resolved).toBe(false); // ...and has not resolved while the file is not in place
    expect(await readdir(tmp.dir)).not.toContain('journal.json');
    open_();
    const written = await p;
    expect(written).toEqual({ ...e, state: 'intended' });
    expect((await onDisk()).entries.map((x) => [x.clientTransferId, x.state])).toEqual([[e.clientTransferId, 'intended']]);
    expect(await open().entries()).toEqual([{ ...e, state: 'intended' }]); // a new start reads it
  });

  it('an append whose flush fails rejects, keeps nothing, and a later append works', async () => {
    const s = open({ renameFile: failingRename });
    await expect(s.append(entry())).rejects.toThrow('disk full');
    expect(await s.entries()).toEqual([]);
    expect(await s.todayMovedMicro('2026-11-23')).toBe(0);
    expect(await readdir(tmp.dir)).not.toContain('journal.json');
    const ok = open();
    await ok.append(entry());
    expect(await ok.entries()).toHaveLength(1);
  });

  it('an append that cannot be written does not count against the day', async () => {
    let fail = false;
    const s = open({ renameFile: (a, b) => (fail ? failingRename() : rename(a, b)) });
    await s.append(entry({ amountMicro: 5 * D }));
    fail = true;
    await expect(s.append(entry({ amountMicro: 7 * D }))).rejects.toThrow();
    expect(await s.todayMovedMicro('2026-11-23')).toBe(5 * D);
  });

  it('an update resolves only once flushed; a failing flush rejects and leaves the entry as it was', async () => {
    let fail = false;
    const s = open({ renameFile: (a, b) => (fail ? failingRename() : rename(a, b)) });
    const e = entry();
    await s.append(e);
    fail = true;
    await expect(s.update(e.clientTransferId, { state: 'accepted', transferId: 'tr-1' })).rejects.toThrow('disk full');
    expect((await s.get(e.clientTransferId))?.state).toBe('intended');
    expect((await onDisk()).entries[0]?.state).toBe('intended');
    fail = false;
    const done = await s.update(e.clientTransferId, { state: 'accepted', transferId: 'tr-1' });
    expect(done).toMatchObject({ state: 'accepted', transferId: 'tr-1' });
    expect((await onDisk()).entries[0]?.state).toBe('accepted');
  });

  it('a journal that cannot be read rejects every call and writes nothing', async () => {
    await mkdir(file('journal.json')); // a folder where the file should be: a read that fails, not "damaged"
    const s = open();
    await expect(s.append(entry())).rejects.toThrow(new FundingStoreError('the funding journal could not be read'));
    await expect(s.todayMovedMicro('2026-11-23')).rejects.toThrow('could not be read');
    await expect(s.dateFor(T0)).rejects.toThrow('could not be read');
    await expect(s.unresolved()).rejects.toThrow('could not be read');
    await rm(file('journal.json'), { recursive: true });
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it('refuses an entry that is not usable, or whose id is already there', async () => {
    const s = open();
    const e = entry();
    await s.append(e);
    await expect(s.append(e)).rejects.toThrow('that funding entry exists');
    const bad: Partial<NewMoveEntry>[] = [
      { clientTransferId: '' },
      { clientTransferId: 'has space' },
      { amountMicro: 0 },
      { amountMicro: -100 },
      { amountMicro: 150 }, // not a whole centicent
      { amountMicro: 1.5 },
      { from: 2, to: 2 },
      { from: -1 },
      { localDate: '23-11-2026' },
      { requestedAtMs: Number.NaN },
      { why: 'other' as 'floor' },
      { state: 'sent' as 'intended' },
      { state: 'complete' as 'intended' },
      { state: 'accepted' as 'intended' },
    ];
    for (const b of bad) await expect(s.append(entry(b))).rejects.toThrow('that is not a usable funding entry');
    expect(await s.entries()).toHaveLength(1);
  });

  it('keeps entries in the order they were appended, including appends made at once', async () => {
    const s = open();
    const es = [entry(), entry(), entry()];
    await Promise.all(es.map((e) => s.append(e)));
    expect((await s.entries()).map((e) => e.clientTransferId)).toEqual(es.map((e) => e.clientTransferId));
  });
});

describe('what is counted against the day', () => {
  it('counts every entry of the date that is not refused: intended, accepted, complete, unknown, lost and failed', async () => {
    const s = open();
    const ids: string[] = [];
    for (const state of ['intended', 'accepted', 'complete', 'unknown', 'lost', 'failed'] as const) {
      const e = entry({ amountMicro: 1 * D });
      ids.push(e.clientTransferId);
      await s.append(e);
      if (state !== 'intended') await s.update(e.clientTransferId, { state });
    }
    expect(await s.todayMovedMicro('2026-11-23')).toBe(6 * D); // a failed move stays counted (the owner's 14a, decision 28)
    const r = entry({ amountMicro: 9 * D });
    await s.append(r);
    expect(await s.todayMovedMicro('2026-11-23')).toBe(15 * D);
    await s.update(r.clientTransferId, { state: 'refused', code: 'invalid_parameters' });
    expect(await s.todayMovedMicro('2026-11-23')).toBe(6 * D); // a refusal with proof gives its amount back
  });

  it('counts only the asked date', async () => {
    const s = open();
    await s.append(entry({ localDate: '2026-11-22', amountMicro: 3 * D }));
    await s.append(entry({ localDate: '2026-11-23', amountMicro: 4 * D }));
    expect(await s.todayMovedMicro('2026-11-23')).toBe(4 * D);
    expect(await s.todayMovedMicro('2026-11-22')).toBe(3 * D);
    expect(await s.todayMovedMicro('2026-11-24')).toBe(0);
  });

  it('an unknown or lost move stays counted: it can never become refused', async () => {
    const s = open();
    const a = entry({ amountMicro: 6 * D });
    await s.append(a);
    await s.update(a.clientTransferId, { state: 'unknown' });
    await expect(s.update(a.clientTransferId, { state: 'refused' })).rejects.toThrow('only an unsent funding entry can be refused');
    await s.update(a.clientTransferId, { state: 'lost' });
    await expect(s.update(a.clientTransferId, { state: 'refused' })).rejects.toThrow('only an unsent funding entry can be refused');
    const b = entry({ amountMicro: 2 * D });
    await s.append(b);
    await s.update(b.clientTransferId, { state: 'accepted', transferId: 't' });
    await expect(s.update(b.clientTransferId, { state: 'refused' })).rejects.toThrow('only an unsent funding entry can be refused');
    expect(await s.todayMovedMicro('2026-11-23')).toBe(8 * D);
  });

  it('the count survives a restart', async () => {
    const a = open();
    await a.append(entry({ amountMicro: 12 * D }));
    const r = entry({ amountMicro: 30 * D });
    await a.append(r);
    await a.update(r.clientTransferId, { state: 'refused' });
    expect(await open().todayMovedMicro('2026-11-23')).toBe(12 * D);
  });
});

describe('updating an entry', () => {
  it('records Kalshi\'s id, the completion time and a code, and keeps them across a restart', async () => {
    const s = open();
    const e = entry();
    await s.append(e);
    await s.update(e.clientTransferId, { state: 'accepted', transferId: 'tr-9' });
    await s.update(e.clientTransferId, { state: 'complete', completeAtMs: T0 + 2500 });
    const back = await open().get(e.clientTransferId);
    expect(back).toEqual({ ...e, state: 'complete', transferId: 'tr-9', completeAtMs: T0 + 2500 });
  });

  it('a patch that leaves a field out leaves it as it was', async () => {
    const s = open();
    const e = entry();
    await s.append(e);
    await s.update(e.clientTransferId, { state: 'accepted', transferId: 'tr-1' });
    await s.update(e.clientTransferId, { state: 'unknown' });
    expect(await s.get(e.clientTransferId)).toMatchObject({ state: 'unknown', transferId: 'tr-1' });
  });

  it('an entry that is complete or refused never changes again, and nothing goes back to intended', async () => {
    const s = open();
    const c = entry();
    await s.append(c);
    await s.update(c.clientTransferId, { state: 'complete', completeAtMs: T0 + 1 });
    for (const state of ['intended', 'accepted', 'unknown', 'lost', 'refused'] as const) {
      await expect(s.update(c.clientTransferId, { state })).rejects.toThrow('that funding entry is final');
    }
    await expect(s.update(c.clientTransferId, { transferId: 'later' })).rejects.toThrow('that funding entry is final');
    const r = entry();
    await s.append(r);
    await s.update(r.clientTransferId, { state: 'refused', code: 'x_y' });
    await expect(s.update(r.clientTransferId, { state: 'accepted' })).rejects.toThrow('that funding entry is final');
    const a = entry();
    await s.append(a);
    await s.update(a.clientTransferId, { state: 'accepted' });
    await expect(s.update(a.clientTransferId, { state: 'intended' })).rejects.toThrow('cannot go back to intended');
    expect(await s.todayMovedMicro('2026-11-23')).toBe(20 * D); // c and a counted, r not
  });

  it('a failed entry (decision 28) can come from any unfinished state, never changes again, and is kept across a restart', async () => {
    const s = open();
    const ids: string[] = [];
    for (const from of ['intended', 'accepted', 'unknown', 'lost'] as const) {
      const e = entry();
      ids.push(e.clientTransferId);
      await s.append(e);
      if (from !== 'intended') await s.update(e.clientTransferId, { state: from });
      await s.update(e.clientTransferId, { state: 'failed', transferId: `t-${from}` });
    }
    const f = ids[1]!;
    for (const state of ['intended', 'accepted', 'complete', 'unknown', 'lost', 'refused'] as const) {
      await expect(s.update(f, { state })).rejects.toThrow('that funding entry is final');
    }
    await expect(s.update(f, { transferId: 'later' })).rejects.toThrow('that funding entry is final');
    await expect(s.update(f, { code: 'later' })).rejects.toThrow('that funding entry is final');
    const again = open();
    expect((await again.get(f))?.state).toBe('failed');
    expect(await again.unresolved()).toEqual([]);
    expect(await again.todayMovedMicro('2026-11-23')).toBe(40 * D);
  });

  it('refuses an unknown id and a change that is not usable', async () => {
    const s = open();
    const e = entry();
    await s.append(e);
    await expect(s.update('nope', { state: 'accepted' })).rejects.toThrow('no such funding entry');
    await expect(s.update(e.clientTransferId, { state: 'sent' as 'accepted' })).rejects.toThrow('that is not a usable funding change');
    await expect(s.update(e.clientTransferId, { completeAtMs: -1 })).rejects.toThrow('that is not a usable funding change');
    expect((await s.get(e.clientTransferId))?.state).toBe('intended');
  });

  it('an entry that is not there is undefined', async () => {
    expect(await open().get('nope')).toBeUndefined();
  });
});

describe('the unresolved entries', () => {
  it('are the intended, accepted and unknown ones, oldest first', async () => {
    const s = open();
    const states = ['intended', 'accepted', 'complete', 'refused', 'unknown', 'lost'] as const;
    const made: Record<string, string> = {};
    for (const [i, state] of states.entries()) {
      const e = entry({ requestedAtMs: T0 + i });
      made[state] = e.clientTransferId;
      await s.append(e);
      if (state !== 'intended') await s.update(e.clientTransferId, { state });
    }
    expect((await open().unresolved()).map((e) => e.clientTransferId)).toEqual([made.intended, made.accepted, made.unknown]);
  });
});

describe('the date', () => {
  it('is the PC\'s local date when nothing later was recorded', async () => {
    const s = open({ localDate: () => '2026-11-23' });
    expect(await s.dateFor(T0)).toBe('2026-11-23');
    await s.append(entry({ localDate: '2026-11-22' }));
    expect(await s.dateFor(T0)).toBe('2026-11-23');
  });

  it('never goes back: a later recorded date wins over a clock set back, also after a restart', async () => {
    const a = open({ localDate: () => '2026-11-23' });
    await a.append(entry({ localDate: '2026-11-25' }));
    expect(await a.dateFor(T0)).toBe('2026-11-25');
    const b = open({ localDate: () => '2026-11-20' });
    expect(await b.dateFor(T0)).toBe('2026-11-25');
    expect((await onDisk()).latestDate).toBe('2026-11-25');
  });

  it('moves forward when the clock does', async () => {
    const s = open({ localDate: (ms) => isoDay(ms) });
    await s.append(entry({ localDate: '2026-11-23' }));
    expect(await s.dateFor(T0 + 2 * DAY)).toBe('2026-11-25');
  });

  it('keeps the latest date when its entries are pruned', async () => {
    let now = T0;
    const s = open({ now: () => now, localDate: () => '2026-11-01' });
    const old = entry({ localDate: '2026-11-30', requestedAtMs: T0 });
    await s.append(old);
    await s.update(old.clientTransferId, { state: 'complete', completeAtMs: T0 });
    now = T0 + JOURNAL_KEEP_MS + DAY;
    await s.append(entry({ localDate: '2026-11-02', requestedAtMs: now }));
    expect((await s.entries()).map((e) => e.localDate)).toEqual(['2026-11-02']);
    expect(await s.dateFor(now)).toBe('2026-11-30');
  });

  it('rejects when the clock gives no date', async () => {
    const s = open({ localDate: () => 'garbage' });
    await expect(s.dateFor(T0)).rejects.toThrow('the date could not be read');
    const t = open({
      localDate: () => {
        throw new Error('clock');
      },
    });
    await expect(t.dateFor(T0)).rejects.toThrow('clock');
  });
});

describe('pruning', () => {
  it('drops entries older than 14 days at the next change, and keeps the newer ones', async () => {
    let now = T0;
    const s = open({ now: () => now });
    const old = entry({ requestedAtMs: T0 });
    const nearly = entry({ requestedAtMs: T0 + 2 * DAY });
    for (const e of [old, nearly]) {
      await s.append(e);
      await s.update(e.clientTransferId, { state: 'complete', completeAtMs: e.requestedAtMs });
    }
    now = T0 + 14 * DAY + 1;
    const fresh = entry({ requestedAtMs: now });
    await s.append(fresh);
    expect((await s.entries()).map((e) => e.clientTransferId)).toEqual([nearly.clientTransferId, fresh.clientTransferId]);
    expect((await onDisk()).entries.map((e) => e.clientTransferId)).toEqual([nearly.clientTransferId, fresh.clientTransferId]);
  });

  it('keeps an entry exactly 14 days old', async () => {
    let now = T0;
    const s = open({ now: () => now });
    const e = entry({ requestedAtMs: T0 });
    await s.append(e);
    await s.update(e.clientTransferId, { state: 'complete', completeAtMs: T0 });
    now = T0 + 14 * DAY;
    await s.append(entry({ requestedAtMs: now }));
    expect(await s.entries()).toHaveLength(2);
  });

  it("counts the 14 days from the journal's own latest entry, so a clock set far forward empties nothing", async () => {
    let now = T0;
    const s = open({ now: () => now });
    const e = entry({ requestedAtMs: T0 });
    await s.append(e);
    await s.update(e.clientTransferId, { state: 'complete', completeAtMs: T0 });
    now = T0 + 400 * DAY; // the wall clock jumps; no entry is newer
    const r = entry({ requestedAtMs: T0 + DAY });
    await s.append(r);
    await s.update(r.clientTransferId, { state: 'complete', completeAtMs: T0 + DAY });
    expect((await s.entries()).map((x) => x.clientTransferId)).toEqual([e.clientTransferId, r.clientTransferId]);
    expect(await s.todayMovedMicro('2026-11-23')).toBe(20 * D);
  });

  it('keeps an old entry that is still unresolved, so the restart looks it up', async () => {
    let now = T0;
    const s = open({ now: () => now });
    const stuck = entry({ requestedAtMs: T0 });
    await s.append(stuck);
    await s.update(stuck.clientTransferId, { state: 'unknown' });
    now = T0 + 30 * DAY;
    const fresh = entry({ requestedAtMs: now });
    await s.append(fresh);
    await s.update(fresh.clientTransferId, { state: 'complete', completeAtMs: now });
    expect(await s.entries()).toHaveLength(2);
    expect((await s.unresolved()).map((e) => e.clientTransferId)).toEqual([stuck.clientTransferId]);
  });
});

describe('a damaged file', () => {
  it('is kept as .bad; the journal starts empty and says so, and works again', async () => {
    await writeFile(file('journal.json'), '{ not json');
    const lines: string[] = [];
    const s = open({ log: (l) => lines.push(l) });
    expect(await s.entries()).toEqual([]);
    expect(await s.restoreNotice()).toBe('started-empty');
    expect(await readFile(file('journal.json.bad'), 'utf8')).toBe('{ not json');
    expect(lines.some((l) => l.includes('could not be understood'))).toBe(true);
    await s.append(entry());
    expect(await s.restoreNotice()).toBe('started-empty'); // for this start; the block outlives it (below)
    expect(await readFile(file('journal.json.bad'), 'utf8')).toBe('{ not json'); // never overwritten
    expect(await open().entries()).toHaveLength(1);
  });

  it('is damaged when one entry is not usable or an id repeats (never silently dropped)', async () => {
    const good = { ...entry(), state: 'intended' };
    for (const entries of [[{ ...good, amountMicro: 150 }], [good, good], [{ ...good, state: 'sent' }], [{ ...good, from: 2, to: 2 }]]) {
      await rm(tmp.dir, { recursive: true, force: true });
      await mkdir(tmp.dir);
      await writeFile(file('journal.json'), JSON.stringify({ version: 1, entries }));
      const s = open();
      expect(await s.entries()).toEqual([]);
      expect(await readdir(tmp.dir)).toContain('journal.json.bad');
    }
  });

  it('a file of another version is damaged', async () => {
    await writeFile(file('journal.json'), JSON.stringify({ version: 2, entries: [] }));
    expect(await open().restoreNotice()).toBe('started-empty');
    expect(await readdir(tmp.dir)).toContain('journal.json.bad');
  });

  it('is restored from the backup, with a notice, when one is there', async () => {
    let now = T0;
    const a = open({ now: () => now });
    const first = entry();
    await a.append(first);
    now = T0 + 2 * 60 * 60 * 1000; // an hour has passed: the next change refreshes the backup
    const second = entry({ requestedAtMs: now });
    await a.append(second);
    expect(await readdir(tmp.dir)).toContain('journal.json.bak');
    await writeFile(file('journal.json'), 'damaged');
    const b = open({ now: () => now });
    expect((await b.entries()).map((e) => e.clientTransferId)).toEqual([first.clientTransferId]);
    expect(await b.restoreNotice()).toBe('restored-from-backup');
  });
});

describe('the block after a lost record of the day', () => {
  it('a fresh journal, and one that was read whole, block nothing', async () => {
    const a = open();
    expect(await a.movesBlocked('2026-11-23')).toBe(false);
    await a.append(entry());
    expect(await open().movesBlocked('2026-11-23')).toBe(false);
    expect((await onDisk() as { blockedDate?: string }).blockedDate).toBeUndefined();
  });

  it('a damaged file blocks today at once, with nothing else asked of the journal, and the block survives a restart', async () => {
    await writeFile(file('journal.json'), '{ not json');
    const s = open();
    expect(await s.movesBlocked('2026-11-23')).toBe(true);
    expect((await onDisk() as { blockedDate?: string }).blockedDate).toBe('2026-11-23');
    const again = open(); // a restart: the main file is there now, the damage is no longer visible
    expect(await again.restoreNotice()).toBeUndefined();
    expect(await again.movesBlocked('2026-11-23')).toBe(true);
    await again.append(entry()); // entries are still kept; the block stays
    expect(await open().movesBlocked('2026-11-23')).toBe(true);
  });

  it('the next local date unblocks, and moves count against it', async () => {
    await writeFile(file('journal.json'), 'garbage');
    expect(await open().movesBlocked('2026-11-23')).toBe(true);
    const next = open({ localDate: () => '2026-11-24' });
    expect(await next.dateFor(T0)).toBe('2026-11-24');
    expect(await next.movesBlocked('2026-11-24')).toBe(false);
    expect(await next.movesBlocked('2026-11-23')).toBe(true);
  });

  it('a clock set back cannot unblock: the date stays the blocked one', async () => {
    await writeFile(file('journal.json'), 'garbage');
    expect(await open().movesBlocked('2026-11-23')).toBe(true);
    const back = open({ localDate: () => '2026-11-20' });
    const date = await back.dateFor(T0);
    expect(date).toBe('2026-11-23');
    expect(await back.movesBlocked(date)).toBe(true);
  });

  it('a restore from the backup blocks the same way, also after a restart', async () => {
    let now = T0;
    const a = open({ now: () => now });
    await a.append(entry());
    now = T0 + 2 * 60 * 60 * 1000;
    await a.append(entry({ requestedAtMs: now }));
    await writeFile(file('journal.json'), 'damaged');
    const b = open({ now: () => now });
    expect(await b.restoreNotice()).toBe('restored-from-backup');
    expect(await b.movesBlocked('2026-11-23')).toBe(true);
    expect(await open({ now: () => now }).movesBlocked('2026-11-23')).toBe(true);
  });

  it('the block is kept when entries are pruned', async () => {
    let now = T0;
    await writeFile(file('journal.json'), 'garbage');
    const s = open({ now: () => now });
    const e = entry({ requestedAtMs: T0 });
    await s.append(e);
    await s.update(e.clientTransferId, { state: 'complete', completeAtMs: T0 });
    now = T0 + 20 * DAY;
    await s.append(entry({ requestedAtMs: now }));
    expect(await s.entries()).toHaveLength(1);
    expect(await open({ now: () => now }).movesBlocked('2026-11-23')).toBe(true);
  });

  it('when the block cannot be written, every call rejects and nothing is made', async () => {
    await writeFile(file('journal.json'), 'garbage');
    const s = open({ renameFile: (a, b) => (b.endsWith('journal.json') ? failingRename() : rename(a, b)) });
    await expect(s.append(entry())).rejects.toThrow('disk full');
    await expect(s.movesBlocked('2026-11-23')).rejects.toThrow('disk full');
    await expect(s.todayMovedMicro('2026-11-23')).rejects.toThrow('disk full');
    // once the disk works again the block is written and holds
    const ok = open();
    expect(await ok.movesBlocked('2026-11-23')).toBe(true);
  });
});

describe('the cash a shard has sent away (pendingOutMicro)', () => {
  const SETTLE = 15_000;
  const make = async (s: FundingStore, over: Partial<NewMoveEntry>, state?: 'accepted' | 'complete' | 'unknown' | 'lost' | 'failed', completeAtMs?: number) => {
    const e = entry(over);
    await s.append(e);
    if (state) await s.update(e.clientTransferId, { state, ...(completeAtMs !== undefined ? { completeAtMs } : {}) });
    return e;
  };

  it('counts intended, accepted and unknown moves out of the shard, whatever their age', async () => {
    const s = open();
    await make(s, { from: 2, to: 0, amountMicro: 1 * D, requestedAtMs: T0 - 5 * DAY });
    await make(s, { from: 2, to: 0, amountMicro: 2 * D }, 'accepted');
    await make(s, { from: 2, to: 3, amountMicro: 4 * D }, 'unknown');
    expect(await s.pendingOutMicro(2, T0 + 10 * DAY)).toBe(7 * D);
  });

  it('counts a complete move only for SETTLE_MS after it completed', async () => {
    const s = open();
    await make(s, { from: 2, to: 0, amountMicro: 3 * D }, 'complete', T0);
    expect(await s.pendingOutMicro(2, T0)).toBe(3 * D);
    expect(await s.pendingOutMicro(2, T0 + SETTLE - 1)).toBe(3 * D);
    expect(await s.pendingOutMicro(2, T0 + SETTLE)).toBe(0);
    expect(await s.pendingOutMicro(2, T0 + SETTLE + 1)).toBe(0);
  });

  it('leaves out refused, lost and failed moves, moves out of another shard, and moves into the shard', async () => {
    const s = open();
    await make(s, { from: 2, to: 0, amountMicro: 1 * D }, 'lost');
    await make(s, { from: 2, to: 0, amountMicro: 8 * D }, 'failed'); // its amount is back on shard 2 (decision 28)
    await make(s, { from: 2, to: 0, amountMicro: 1 * D });
    const r = await make(s, { from: 2, to: 0, amountMicro: 5 * D });
    await s.update(r.clientTransferId, { state: 'refused' });
    await make(s, { from: 3, to: 2, amountMicro: 6 * D });
    await make(s, { from: 0, to: 2, amountMicro: 7 * D }, 'complete', T0);
    expect(await s.pendingOutMicro(2, T0)).toBe(1 * D); // only the intended one
    expect(await s.pendingOutMicro(3, T0)).toBe(6 * D);
    expect(await s.pendingOutMicro(0, T0)).toBe(7 * D);
    expect(await s.pendingOutMicro(5, T0)).toBe(0);
  });

  it("survives a restart and rejects when the journal can't be read", async () => {
    await make(open(), { from: 2, to: 0, amountMicro: 2 * D });
    expect(await open().pendingOutMicro(2, T0)).toBe(2 * D);
    await rm(file('journal.json'));
    await rm(file('journal.json.bak'), { force: true });
    await mkdir(file('journal.json'));
    await expect(open().pendingOutMicro(2, T0)).rejects.toThrow('could not be read');
  });
});

describe('when cash last arrived at a shard (lastCompleteTo)', () => {
  it('is the latest completeAtMs of a complete move to the shard, and nothing else counts', async () => {
    const s = open();
    expect(await s.lastCompleteTo(2)).toBeUndefined();
    const put = async (over: Partial<NewMoveEntry>, state: 'accepted' | 'complete', completeAtMs?: number) => {
      const e = entry(over);
      await s.append(e);
      await s.update(e.clientTransferId, { state, ...(completeAtMs !== undefined ? { completeAtMs } : {}) });
    };
    await put({ from: 0, to: 2 }, 'complete', T0 + 1000);
    await put({ from: 3, to: 2 }, 'complete', T0 + 5000);
    await put({ from: 0, to: 2 }, 'complete', T0 + 3000);
    await put({ from: 0, to: 2 }, 'accepted'); // not complete
    await put({ from: 0, to: 3 }, 'complete', T0 + 9000); // another shard
    await put({ from: 2, to: 0 }, 'complete', T0 + 9500); // out of the shard
    expect(await s.lastCompleteTo(2)).toBe(T0 + 5000);
    expect(await s.lastCompleteTo(3)).toBe(T0 + 9000);
    expect(await s.lastCompleteTo(5)).toBeUndefined();
    expect(await open().lastCompleteTo(2)).toBe(T0 + 5000);
  });

  it("rejects when the journal can't be read", async () => {
    await mkdir(file('journal.json'));
    await expect(open().lastCompleteTo(2)).rejects.toThrow('could not be read');
  });
});

describe('blocking a date by hand (blockDate)', () => {
  it('blocks that date, flushed before it resolves, and the block survives a restart', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held = false;
    const s = open({
      renameFile: async (a, b) => {
        if (held) await gate;
        await rename(a, b);
      },
    });
    await s.append(entry());
    held = true;
    let done = false;
    const p = s.blockDate('2026-11-23').then(() => (done = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(done).toBe(false);
    release();
    await p;
    expect(await s.movesBlocked('2026-11-23')).toBe(true);
    expect(((await onDisk()) as { blockedDate?: string }).blockedDate).toBe('2026-11-23');
    expect(await open().movesBlocked('2026-11-23')).toBe(true);
    expect(await open().movesBlocked('2026-11-24')).toBe(false);
  });

  it('works on an empty journal, keeps the date for dateFor, and survives pruning', async () => {
    let now = T0;
    const s = open({ now: () => now });
    await s.blockDate('2026-11-23');
    expect(await s.dateFor(T0)).toBe('2026-11-23');
    const e = entry({ requestedAtMs: T0 });
    await s.append(e);
    await s.update(e.clientTransferId, { state: 'complete', completeAtMs: T0 });
    now = T0 + 20 * DAY;
    await s.append(entry({ requestedAtMs: now }));
    expect(await s.entries()).toHaveLength(1);
    expect(await open({ now: () => now }).movesBlocked('2026-11-23')).toBe(true);
  });

  it('a later date moves the block forward and an earlier one never lowers it', async () => {
    const s = open();
    await s.blockDate('2026-11-23');
    await s.blockDate('2026-11-22');
    expect(await s.movesBlocked('2026-11-23')).toBe(true);
    await s.blockDate('2026-11-25');
    expect(await s.movesBlocked('2026-11-25')).toBe(true);
    expect(await s.movesBlocked('2026-11-26')).toBe(false);
    expect(await s.dateFor(T0)).toBe('2026-11-25'); // dateFor never goes before the block
  });

  it('refuses what is not a date, writing nothing', async () => {
    const s = open();
    await expect(s.blockDate('tomorrow')).rejects.toThrow('not a usable date');
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it("rejects when it can't be written, and the date is then not blocked", async () => {
    let fail = false;
    const s = open({ renameFile: (a, b) => (fail ? failingRename() : rename(a, b)) });
    await s.append(entry());
    fail = true;
    await expect(s.blockDate('2026-11-23')).rejects.toThrow('disk full');
    expect(await s.movesBlocked('2026-11-23')).toBe(false);
  });
});
