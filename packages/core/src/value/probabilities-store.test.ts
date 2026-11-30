import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_OWNER_PROBABILITY } from '@improvedbroccoli/protocol';
import { useTempDir } from '../test-support/temp-dir';
import { MAX_PROBABILITIES_BYTES, PROBABILITIES_FILE, ProbabilitiesError, ProbabilitiesStore } from './probabilities-store';

const tmp = useTempDir('improvedbroccoli-prob-');

const file = (name = PROBABILITIES_FILE) => path.join(tmp.dir, name);
const open = (o: { renameFile?: (from: string, to: string) => Promise<void> } = {}) => new ProbabilitiesStore({ dir: tmp.dir, readRetryMs: 1, ...o });
const put = (text: string, name = PROBABILITIES_FILE) => writeFile(file(name), text, 'utf8');
const events = async (s: ProbabilitiesStore) => Object.fromEntries([...(await s.all()).events].map(([e, st]) => [e, { method: st.method, values: Object.fromEntries(st.values) }]));
const entry = (market: string, value: number | null) => ({ marketTicker: market, value });

describe('the probabilities file', () => {
  it('a first start has nothing and writes nothing', async () => {
    expect(await open().all()).toEqual({ events: new Map() });
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it('saves values in the documented format and keeps them across a restart', async () => {
    const s = open();
    const r = await s.setValues('KX-1', [entry('KX-1-A', 455), entry('KX-1-B', 0)]);
    expect(r.changes).toEqual([entry('KX-1-A', 455), entry('KX-1-B', 0)]);
    expect(JSON.parse(await readFile(file(), 'utf8'))).toEqual({ v: 1, events: { 'KX-1': { method: 'power', markets: { 'KX-1-A': 455, 'KX-1-B': 0 } } } });
    expect(await events(open())).toEqual({ 'KX-1': { method: 'power', values: { 'KX-1-A': 455, 'KX-1-B': 0 } } });
  });

  it('the values of one call are saved together or not at all', async () => {
    const s = open();
    await s.setValues('KX-1', [entry('KX-1-A', 100)]);
    await expect(s.setValues('KX-1', [entry('KX-1-A', 200), entry('KX-1-B', MAX_OWNER_PROBABILITY + 1)])).rejects.toBeInstanceOf(ProbabilitiesError);
    expect(await events(s)).toEqual({ 'KX-1': { method: 'power', values: { 'KX-1-A': 100 } } });
    expect(await events(open())).toEqual({ 'KX-1': { method: 'power', values: { 'KX-1-A': 100 } } });
  });

  it('reports only the markets whose value changed, and a call that changes nothing writes nothing', async () => {
    let renames = 0;
    const s = open({
      renameFile: async (from, to) => {
        renames++;
        await rename(from, to);
      },
    });
    await s.setValues('KX-1', [entry('KX-1-A', 100), entry('KX-1-B', 200)]);
    expect(renames).toBe(1);
    const r = await s.setValues('KX-1', [entry('KX-1-A', 100), entry('KX-1-B', 250), entry('KX-1-C', null)]);
    expect(r.changes).toEqual([entry('KX-1-B', 250)]);
    expect(renames).toBe(2);
    const none = await s.setValues('KX-1', [entry('KX-1-A', 100), entry('KX-1-C', null)]);
    expect(none.changes).toEqual([]);
    expect((await s.setMethod('KX-1', 'power')).changed).toBe(false);
    expect(renames).toBe(2);
  });

  it('clearing the last value of an event on the default method removes the entry; another method keeps it', async () => {
    const s = open();
    await s.setValues('KX-1', [entry('KX-1-A', 100)]);
    await s.setValues('KX-1', [entry('KX-1-A', null)]);
    expect(JSON.parse(await readFile(file(), 'utf8'))).toEqual({ v: 1, events: {} });
    expect((await s.all()).events.size).toBe(0);

    await s.setMethod('KX-2', 'shin');
    await s.setValues('KX-2', [entry('KX-2-A', 5)]);
    await s.setValues('KX-2', [entry('KX-2-A', null)]);
    expect(await events(open())).toEqual({ 'KX-2': { method: 'shin', values: {} } });
    // choosing the default again with no values leaves nothing to keep
    await s.setMethod('KX-2', 'power');
    expect(JSON.parse(await readFile(file(), 'utf8'))).toEqual({ v: 1, events: {} });
  });

  it('two changes asked for at once are both saved, one after the other', async () => {
    const s = open();
    await Promise.all([s.setValues('KX-1', [entry('KX-1-A', 100)]), s.setMethod('KX-1', 'shin'), s.setValues('KX-1', [entry('KX-1-B', 200)])]);
    const expected = { 'KX-1': { method: 'shin', values: { 'KX-1-A': 100, 'KX-1-B': 200 } } };
    expect(await events(s)).toEqual(expected);
    expect(await events(open())).toEqual(expected);
  });

  it('a change that fails, asked for just before one that works, does not undo or stop it', async () => {
    let renames = 0;
    const s = open({
      renameFile: async (from, to) => {
        // the first write fails; the later ones work
        if (renames++ === 0) throw new Error('disk');
        await rename(from, to);
      },
    });
    const [failed, worked] = await Promise.allSettled([s.setValues('KX-1', [entry('KX-1-A', 1)]), s.setValues('KX-2', [entry('KX-2-A', 2)])]);
    expect(failed.status).toBe('rejected');
    expect(worked.status).toBe('fulfilled');
    const expected = { 'KX-2': { method: 'power', values: { 'KX-2-A': 2 } } };
    expect(await events(s)).toEqual(expected);
    expect(await events(open())).toEqual(expected);
  });

  it('a refused change to a new event leaves it with no entry', async () => {
    const s = open();
    await expect(s.setValues('NEW-1', [entry('A', 5), entry('B', 1001)])).rejects.toBeInstanceOf(ProbabilitiesError);
    await expect(s.setMethod('NEW-2', 'median' as never)).rejects.toBeInstanceOf(ProbabilitiesError);
    expect((await s.all()).events.size).toBe(0);
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it('the entry of an event that says nothing leaves the file with the next write', async () => {
    await put('{"v":1,"events":{"KX-1":{"method":"power","markets":{}},"KX-2":{"method":"shin","markets":{"A":5}}}}');
    const s = open();
    await s.setValues('KX-3', [entry('B', 7)]);
    const saved = JSON.parse(await readFile(file(), 'utf8')) as { events: Record<string, unknown> };
    expect(Object.keys(saved.events).sort()).toEqual(['KX-2', 'KX-3']);
  });

  it('an event with no values and the default method in a file is read as no entry', async () => {
    await put('{"v":1,"events":{"KX-1":{"method":"power","markets":{}},"KX-2":{"method":"shin","markets":{}}}}');
    expect(await events(open())).toEqual({ 'KX-2': { method: 'shin', values: {} } });
  });

  it('keeps the entries of events it knows nothing about (settled events are never dropped)', async () => {
    const s = open();
    await s.setValues('OLD-1', [entry('OLD-1-A', 1000)]);
    await s.setValues('NEW-1', [entry('NEW-1-A', 1)]);
    expect(Object.keys(await events(open())).sort()).toEqual(['NEW-1', 'OLD-1']);
  });

  it('a ticker like "constructor" is an ordinary ticker', async () => {
    const s = open();
    await s.setValues('constructor', [entry('constructor', 7)]);
    expect(await events(open())).toEqual({ constructor: { method: 'power', values: { constructor: 7 } } });
  });

  it('every real change refreshes the backups', async () => {
    const s = open();
    await s.setValues('KX-1', [entry('KX-1-A', 1)]);
    await s.setValues('KX-1', [entry('KX-1-A', 2)]);
    await s.setValues('KX-1', [entry('KX-1-A', 3)]);
    expect(JSON.parse(await readFile(file(`${PROBABILITIES_FILE}.bak`), 'utf8')).events['KX-1'].markets['KX-1-A']).toBe(2);
    expect(JSON.parse(await readFile(file(`${PROBABILITIES_FILE}.bak2`), 'utf8')).events['KX-1'].markets['KX-1-A']).toBe(1);
  });

  it('a change that cannot be written is undone and nothing is half saved', async () => {
    let fail = false;
    const s = open({
      renameFile: async (from, to) => {
        if (fail) throw new Error('disk');
        await rename(from, to);
      },
    });
    await s.setValues('KX-1', [entry('KX-1-A', 1)]);
    fail = true;
    await expect(s.setValues('KX-1', [entry('KX-1-A', 2)])).rejects.toThrow();
    await expect(s.setMethod('KX-1', 'shin')).rejects.toThrow();
    expect(await events(s)).toEqual({ 'KX-1': { method: 'power', values: { 'KX-1-A': 1 } } });
    expect(await events(open())).toEqual({ 'KX-1': { method: 'power', values: { 'KX-1-A': 1 } } });
  });

  it('refuses what is not an event, a market, a probability, a method or a set of values, and writes nothing', async () => {
    const s = open();
    const bad: Array<() => Promise<unknown>> = [
      () => s.setValues('', [entry('A', 1)]),
      () => s.setValues('bad ticker', [entry('A', 1)]),
      () => s.setValues('KX-1', [entry('bad/market', 1)]),
      () => s.setValues('KX-1', [entry('A', -1)]),
      () => s.setValues('KX-1', [entry('A', 1001)]),
      () => s.setValues('KX-1', [entry('A', 45.5)]),
      () => s.setValues('KX-1', [entry('A', Number.NaN)]),
      () => s.setValues('KX-1', [entry('A', '5' as unknown as number)]),
      () => s.setValues('KX-1', [entry('A', 1), entry('A', 2)]),
      () => s.setValues(5 as never, [entry('A', 1)]),
      () => s.setValues('KX-1', [entry(5 as never, 1)]),
      () => s.setValues('KX-1', [{ value: 1 } as never]),
      () => s.setValues('KX-1', [{ marketTicker: 'A' } as never]),
      () => s.setValues('KX-1', [null as never]),
      () => s.setValues('KX-1', {} as never),
      () => s.setValues('KX-1', null as never),
      () => s.setValues('KX-1', [entry('M'.repeat(101), 1)]),
      () => s.setValues('E'.repeat(101), [entry('A', 1)]),
      () => s.setValues('KX-1', Array.from({ length: 201 }, (_, i) => entry(`M${i}`, 1))),
      () => s.setMethod('KX-1', 'median' as never),
    ];
    for (const run of bad) await expect(run()).rejects.toBeInstanceOf(ProbabilitiesError);
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it('takes the characters and the length a ticker may have, in an event and in a market, set and read back', async () => {
    const s = open();
    const longest = 'A'.repeat(100);
    await s.setValues('A.b_c-9', [entry('1A-2', 1), entry('z.y_x-0', 2), entry(longest, 3)]);
    await s.setValues(longest, [entry(longest, 4)]);
    await s.setValues('9', [entry('Z', 5)]);
    const again = await events(open());
    expect(Object.keys(again).sort()).toEqual(['9', 'A.b_c-9', longest]);
    expect(again['A.b_c-9']!.values).toEqual({ '1A-2': 1, 'z.y_x-0': 2, [longest]: 3 });
    for (const bad of ['.X', '-X', '_X', 'a b', 'a/b', 'é', 'a+b']) {
      await expect(s.setValues(bad, [entry('A', 1)])).rejects.toBeInstanceOf(ProbabilitiesError);
      await expect(s.setValues('KX-1', [entry(bad, 1)])).rejects.toBeInstanceOf(ProbabilitiesError);
    }
  });

  it('accepts 200 values at once', async () => {
    const s = open();
    const r = await s.setValues('KX-1', Array.from({ length: 200 }, (_, i) => entry(`M${i}`, i)));
    expect(r.changes).toHaveLength(200);
  });

  it('accepts the whole range, 0 and 1000 included', async () => {
    const s = open();
    const r = await s.setValues('KX-1', [entry('A', 0), entry('B', 1000)]);
    expect(r.changes).toHaveLength(2);
  });
});

describe('a file that cannot be used', () => {
  const damaged: Array<[string, string]> = [
    ['not JSON', '{"v":1,"events":'],
    ['another version', '{"v":2,"events":{}}'],
    ['no version', '{"events":{}}'],
    ['an unknown key at the top', '{"v":1,"events":{},"extra":1}'],
    ['an unknown key in an event', '{"v":1,"events":{"E":{"method":"power","markets":{"M":1},"note":"x"}}}'],
    ['an event without a method', '{"v":1,"events":{"E":{"markets":{"M":1}}}}'],
    ['an unknown method', '{"v":1,"events":{"E":{"method":"median","markets":{"M":1}}}}'],
    ['a value above the range', '{"v":1,"events":{"E":{"method":"power","markets":{"M":1001}}}}'],
    ['a negative value', '{"v":1,"events":{"E":{"method":"power","markets":{"M":-1}}}}'],
    ['a fractional value', '{"v":1,"events":{"E":{"method":"power","markets":{"M":45.5}}}}'],
    ['a value that is text', '{"v":1,"events":{"E":{"method":"power","markets":{"M":"5"}}}}'],
    ['a null value', '{"v":1,"events":{"E":{"method":"power","markets":{"M":null}}}}'],
    ['a bad event ticker', '{"v":1,"events":{"bad ticker":{"method":"power","markets":{"M":1}}}}'],
    ['a bad market ticker', '{"v":1,"events":{"E":{"method":"power","markets":{"-M":1}}}}'],
    ['events as a list', '{"v":1,"events":[]}'],
    ['an event that is null', '{"v":1,"events":{"E":null}}'],
    ['an event that is a number', '{"v":1,"events":{"E":5}}'],
    ['markets as a list', '{"v":1,"events":{"E":{"method":"power","markets":[1]}}}'],
    ['markets that are a number', '{"v":1,"events":{"E":{"method":"power","markets":5}}}'],
    ['markets that are null', '{"v":1,"events":{"E":{"method":"power","markets":null}}}'],
    ['an event ticker of 101 characters', `{"v":1,"events":{"${'E'.repeat(101)}":{"method":"power","markets":{"M":1}}}}`],
    ['a market ticker of 101 characters', `{"v":1,"events":{"E":{"method":"power","markets":{"${'M'.repeat(101)}":1}}}}`],
    ['a market that is usable after one that is not', '{"v":1,"events":{"E":{"method":"power","markets":{"-M":1,"N":2}}}}'],
    ['an event that is usable after one that is not', '{"v":1,"events":{"bad ticker":{"method":"power","markets":{"M":1}},"F":{"method":"power","markets":{"N":2}}}}'],
  ];

  it.each(damaged)('%s: set aside as .bad, started empty with a notice, and the next save works', async (_name, text) => {
    await put(text);
    const s = open();
    const all = await s.all();
    expect(all.events.size).toBe(0);
    expect(all.notice).toBe('started-empty');
    expect(await readFile(file(`${PROBABILITIES_FILE}.bad`), 'utf8')).toBe(text);
    await s.setValues('KX-1', [entry('A', 1)]);
    expect((await events(open()))['KX-1']).toBeDefined();
  });

  it('restores the backup when the main file is damaged, and says so', async () => {
    const s = open();
    await s.setValues('KX-1', [entry('A', 1)]);
    await s.setValues('KX-1', [entry('A', 2)]);
    await put('garbage');
    const again = open();
    const all = await again.all();
    expect(all.notice).toBe('restored-from-backup');
    expect(all.events.get('KX-1')!.values.get('A')).toBe(1);
  });

  it('says so when the main file is gone and a backup is used', async () => {
    const s = open();
    await s.setValues('KX-1', [entry('A', 1)]);
    await s.setValues('KX-1', [entry('A', 2)]);
    await rm(file());
    expect((await open().all()).notice).toBe('restored-from-backup');
  });

  it('a file that cannot be read is not damage: every call fails, and the file is left alone', async () => {
    await mkdir(file()); // reading a folder fails with something other than "no such file"
    const s = open();
    await expect(s.all()).rejects.toBeInstanceOf(ProbabilitiesError);
    await expect(s.setValues('KX-1', [entry('A', 1)])).rejects.toBeInstanceOf(ProbabilitiesError);
    expect(await readdir(tmp.dir)).toEqual([PROBABILITIES_FILE]);
  });
});

describe('the 1 MB limit', () => {
  const limit = MAX_PROBABILITIES_BYTES;
  /**
   * A valid file of exactly `limit + over` bytes: one event holding as many markets as fit, its name padded to absorb the rest, so
   * the file has no room left (a market adds 12 bytes, `worst-case` for `power` adds 5).
   */
  const sizes = new Map<number, { text: string; event: string; markets: number }>();
  function fileOfSize(over = 0): { text: string; event: string; markets: number } {
    const cached = sizes.get(over); // built once per size: a string is immutable, so the tests can share it
    if (cached) return cached;
    const build = (event: string, n: number): string =>
      `{"v":1,"events":{"${event}":{"method":"power","markets":{${Array.from({ length: n }, (_, i) => `"M${String(i).padStart(6, '0')}":1`).join(',')}}}}}`;
    const perMarket = '"M000001":1,'.length;
    const n = Math.floor((limit + over - build('E', 0).length) / perMarket);
    const pad = limit + over - build('E', n).length;
    const event = `E${'x'.repeat(pad)}`;
    const text = build(event, n);
    expect(Buffer.byteLength(text)).toBe(limit + over);
    const made = { text, event, markets: n };
    sizes.set(over, made);
    return made;
  }

  it('the limit is 1 000 000 bytes, and the file is called probabilities.json', () => {
    expect(MAX_PROBABILITIES_BYTES).toBe(1_000_000);
    expect(PROBABILITIES_FILE).toBe('probabilities.json');
  });

  it('refuses a change only when the file grows past the limit: one that lands on it is allowed', async () => {
    const exact = fileOfSize(-12);
    await put(exact.text);
    const s = open();
    await s.setValues(exact.event, [entry('M999999', 1)]);
    expect(Buffer.byteLength(await readFile(file(), 'utf8'))).toBe(limit);
    await rm(file());
    const past = fileOfSize(-11);
    await put(past.text);
    await expect(open().setValues(past.event, [entry('M999999', 1)])).rejects.toThrow('the probabilities file is full');
  });

  it('refuses a change that would take the file past it, changes nothing, and still allows one that does not grow it', async () => {
    const { text, event, markets } = fileOfSize();
    await put(text);
    const s = open();
    let renames = 0;
    const counting = open({
      renameFile: async (from, to) => {
        renames++;
        await rename(from, to);
      },
    });
    for (const store of [s, counting]) {
      await expect(store.setValues(event, [entry('NEWMARKET', 1)])).rejects.toThrow(new ProbabilitiesError('the probabilities file is full'));
      await expect(store.setValues('OTHER-EVENT', [entry('NEWMARKET', 1)])).rejects.toBeInstanceOf(ProbabilitiesError);
    }
    expect(renames).toBe(0);
    expect(await readFile(file(), 'utf8')).toBe(text);
    expect((await s.all()).events.get(event)!.values.size).toBe(markets);
    expect((await s.all()).events.has('OTHER-EVENT')).toBe(false); // the refused new event left no entry behind

    // A change that keeps the size, and one that shrinks it, are allowed at the limit...
    const same = await s.setValues(event, [entry('M000000', 2)]);
    expect(same.changes).toEqual([entry('M000000', 2)]);
    const cleared = await s.setValues(event, [entry('M000001', null)]);
    expect(cleared.changes).toEqual([entry('M000001', null)]);
    // ...and what the clear made room for can be used again.
    await s.setValues(event, [entry('M000001', 1)]);
    expect((await s.all()).events.get(event)!.values.size).toBe(markets);
  });

  it('a method change that grows the file is refused when full, and one that shrinks it is not', async () => {
    const { text, event } = fileOfSize();
    await put(text);
    const s = open();
    await expect(s.setMethod(event, 'worst-case')).rejects.toThrow('the probabilities file is full');
    expect((await s.all()).events.get(event)!.method).toBe('power');
    expect((await s.setMethod(event, 'shin')).changed).toBe(true);
  });

  it('a file already over the limit is read; changes that shrink it are allowed and growing ones are refused', async () => {
    const { text, event } = fileOfSize(5000);
    await put(text);
    const s = open();
    expect((await s.all()).events.get(event)!.values.size).toBeGreaterThan(0);
    await expect(s.setValues(event, [entry('NEWMARKET', 1)])).rejects.toThrow('the probabilities file is full');
    await s.setValues(event, [entry('M000000', null)]);
    // a change that keeps the size of a file over the limit is allowed too
    const kept = await s.setValues(event, [entry('M000001', 2)]);
    expect(kept.changes).toEqual([entry('M000001', 2)]);
  });
});
