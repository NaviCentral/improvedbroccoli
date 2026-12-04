import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { MAX_DRAWINGS, type Drawing, type DrawingAlert } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { DrawingsError, DrawingsStore, MAX_DRAWN_INSTRUMENTS } from './drawings-store';
import { useTempDir } from './test-support/temp-dir';

const tmp = useTempDir('improvedbroccoli-drawings-');
const open = (now?: () => number) => new DrawingsStore({ dir: tmp.dir, readRetryMs: 1, ...(now ? { now } : {}) });
const { file } = tmp;
const line = (id: string, price: number): Drawing => ({ id, kind: 'horizontalLine', points: [{ time: 1_767_225_600, price }] });
const trend = (id: string): Drawing => ({ id, kind: 'trendLine', points: [{ time: 1_767_225_600, price: 120 }, { time: 1_767_229_200, price: 130.25 }] });
const onFile = async () => JSON.parse(await readFile(file('drawings.json'), 'utf8'));
const hasBad = async () => (await readdir(tmp.dir)).some((f) => f.startsWith('drawings.json.bad'));
/** An instrument's drawings as the store hands them out (its notice aside). */
const drawingsOf = async (store: DrawingsStore, ticker: string) => (await store.get(ticker)).drawings;

describe("each instrument's drawings", () => {
  it('a first start has none for any instrument, and writes nothing until one is saved', async () => {
    expect(await drawingsOf(open(), 'KXBTCPERP')).toEqual([]);
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it("keeps each instrument's own, in the order drawn, across a restart, and hands out copies of its own", async () => {
    const store = open();
    await store.save('KXBTCPERP', [trend('d2'), line('d1', 50_000)], []);
    await store.save('KXE-1-B45', [line('a', 45.5)], []);
    const handed = await drawingsOf(store, 'KXBTCPERP');
    handed[0]!.points[0]!.price = 1;
    handed.push(line('x', 2));
    expect(await drawingsOf(store, 'KXBTCPERP')).toEqual([trend('d2'), line('d1', 50_000)]);
    const again = open();
    expect(await drawingsOf(again, 'KXBTCPERP')).toEqual([trend('d2'), line('d1', 50_000)]);
    expect(await drawingsOf(again, 'KXE-1-B45')).toEqual([line('a', 45.5)]);
    expect(await drawingsOf(again, 'KXETHPERP')).toEqual([]);
  });

  it("keeps a text's words, and a drawing locked, across a restart", async () => {
    const words: Drawing = { id: 't1', kind: 'text', points: [{ time: 1_767_225_600, price: 125 }], text: 'Support — watch 😀', locked: true };
    await open().save('KXBTCPERP', [words], []);
    expect(await drawingsOf(open(), 'KXBTCPERP')).toEqual([words]);
  });

  it("a save replaces the instrument's whole list, and an empty one drops the instrument from the file", async () => {
    const store = open();
    await store.save('KXBTCPERP', [line('d1', 1), line('d2', 2)], []);
    await store.save('KXETHPERP', [line('e1', 3)], []);
    await store.save('KXBTCPERP', [line('d2', 2)], []);
    expect(await drawingsOf(open(), 'KXBTCPERP')).toEqual([line('d2', 2)]);
    await store.save('KXBTCPERP', [], []);
    expect(await onFile()).toEqual({ version: 1, instruments: [{ ticker: 'KXETHPERP', drawings: [line('e1', 3)], alerts: [] }] });
    expect(await drawingsOf(open(), 'KXBTCPERP')).toEqual([]);
  });

  it('a ticker is never an object key: one named as an object\'s own field is an instrument like any other', async () => {
    await open().save('constructor', [line('c', 1)], []);
    expect(await drawingsOf(open(), 'constructor')).toEqual([line('c', 1)]);
    expect(await drawingsOf(open(), 'toString')).toEqual([]);
  });

  it(`keeps at most ${MAX_DRAWN_INSTRUMENTS} instruments: one more is refused and the file is not changed; one emptied frees a place`, async () => {
    const store = open();
    for (let i = 0; i < MAX_DRAWN_INSTRUMENTS; i++) await store.save(`KXI-${i}`, [line('d', i)], []);
    const before = await readFile(file('drawings.json'), 'utf8');
    await expect(store.save('KXONEMORE', [line('d', 1)], [])).rejects.toThrow(new DrawingsError('too many instruments have drawings'));
    expect(await readFile(file('drawings.json'), 'utf8')).toBe(before);
    await store.save('KXI-0', [line('d', 9)], []); // one already there still saves
    await store.save('KXI-1', [], []);
    await store.save('KXONEMORE', [line('d', 1)], []);
    expect(await drawingsOf(open(), 'KXONEMORE')).toEqual([line('d', 1)]);
  });

  it("a save that can't be written is undone: the drawings held and the file stay as they were, and the next save goes through", async () => {
    let fail = false;
    const s = new DrawingsStore({ dir: tmp.dir, readRetryMs: 1, renameFile: async (from, to) => { if (fail && from.endsWith('drawings.json.tmp')) throw new Error('disk full'); await (await import('node:fs/promises')).rename(from, to); } });
    const alert: DrawingAlert = { id: 'a1', drawing: 'e1', condition: 'crossing', trigger: 'perBar' };
    await s.save('KXBTCPERP', [line('d1', 1)], []);
    await s.save('KXETHPERP', [line('e1', 2)], [alert]);
    const before = await readFile(file('drawings.json'), 'utf8');
    fail = true;
    await expect(s.save('KXBTCPERP', [line('d1', 1), line('d2', 2)], [])).rejects.toThrow('disk full');
    await expect(s.save('KXETHPERP', [], [])).rejects.toThrow('disk full');
    await expect(s.save('KXSOLPERP', [line('s1', 3)], [])).rejects.toThrow('disk full');
    expect([await drawingsOf(s, 'KXBTCPERP'), await drawingsOf(s, 'KXETHPERP'), await drawingsOf(s, 'KXSOLPERP')]).toEqual([[line('d1', 1)], [line('e1', 2)], []]);
    expect((await s.get('KXETHPERP')).alerts).toEqual([alert]); // the alerts are undone with the rest
    expect(await readFile(file('drawings.json'), 'utf8')).toBe(before);
    fail = false;
    await s.save('KXSOLPERP', [line('s1', 3)], []);
    expect((await onFile()).instruments.map((i: { ticker: string }) => i.ticker)).toEqual(['KXBTCPERP', 'KXETHPERP', 'KXSOLPERP']);
  });

  it('refuses what is not usable (fixed phrase), and the file is not changed', async () => {
    const store = open();
    await store.save('KXBTCPERP', [line('d1', 1)], []);
    const before = await readFile(file('drawings.json'), 'utf8');
    const bad: [string, unknown][] = [
      ['bad ticker', [line('d1', 1)]],
      ['', [line('d1', 1)]],
      ['KXBTCPERP', [line('d1', 1), line('d1', 2)]],
      ['KXBTCPERP', [{ ...line('d1', 1), kind: 'circle' }]],
      ['KXBTCPERP', [{ ...trend('t'), points: [trend('t').points[0]] }]],
      ['KXBTCPERP', [{ ...line('d1', 1), points: [{ time: 1.5, price: 1 }] }]],
      ['KXBTCPERP', Array.from({ length: MAX_DRAWINGS + 1 }, (_, i) => line(`d${i}`, i))],
      ['KXBTCPERP', null],
    ];
    for (const [ticker, drawings] of bad) await expect(store.save(ticker, drawings as Drawing[], []), ticker).rejects.toThrow(new DrawingsError('those drawings are not usable'));
    expect(await readFile(file('drawings.json'), 'utf8')).toBe(before);
    expect(await drawingsOf(open(), 'KXBTCPERP')).toEqual([line('d1', 1)]);
  });
});

describe("each instrument's alerts (decision 57, 179a)", () => {
  const onLine = (id: string, drawing: string): DrawingAlert => ({ id, drawing, condition: 'crossingUp', trigger: 'once' });
  const onPrice: DrawingAlert = { id: 'p1', price: 125.5, condition: 'lessThan', trigger: 'perBarClose', interrupt: true };

  it('keeps alerts with their drawings across a restart, hands out copies, and keeps an instrument with alerts and no drawing', async () => {
    const store = open();
    await store.save('KXBTCPERP', [line('d1', 50_000)], [onLine('a1', 'd1'), onPrice]);
    await store.save('KXETHPERP', [], [onPrice]);
    const handed = await store.get('KXBTCPERP');
    handed.alerts[0]!.condition = 'lessThan';
    handed.alerts.push(onPrice);
    expect((await store.get('KXBTCPERP')).alerts).toEqual([onLine('a1', 'd1'), onPrice]);
    const again = open();
    expect(await again.get('KXBTCPERP')).toEqual({ drawings: [line('d1', 50_000)], alerts: [onLine('a1', 'd1'), onPrice] });
    expect(await again.get('KXETHPERP')).toEqual({ drawings: [], alerts: [onPrice] });
    await again.save('KXETHPERP', [], []);
    expect((await onFile()).instruments.map((i: { ticker: string }) => i.ticker)).toEqual(['KXBTCPERP']);
  });

  it("refuses alerts not usable with the drawings saved with them (fixed phrase), and the file is not changed", async () => {
    const store = open();
    await store.save('KXBTCPERP', [line('d1', 1)], [onLine('a1', 'd1')]);
    const before = await readFile(file('drawings.json'), 'utf8');
    for (const [drawings, alerts] of [
      [[], [onLine('a1', 'd1')]], // its drawing gone, the alert kept
      [[line('d1', 1)], [{ ...onLine('a1', 'd1'), condition: 'entering' }]], // a line isn't entered
      [[line('d1', 1)], [onLine('a1', 'd1'), onLine('a1', 'd1')]],
      [[line('d1', 1)], null],
    ] as [Drawing[], DrawingAlert[]][]) await expect(store.save('KXBTCPERP', drawings, alerts)).rejects.toThrow(new DrawingsError('those drawings are not usable'));
    expect(await readFile(file('drawings.json'), 'utf8')).toBe(before);
  });

  it('reads an entry from before alerts, with none, as having none, not as damage', async () => {
    await writeFile(file('drawings.json'), JSON.stringify({ version: 1, instruments: [{ ticker: 'KXBTCPERP', drawings: [line('d1', 1)] }] }));
    expect(await open().get('KXBTCPERP')).toEqual({ drawings: [line('d1', 1)], alerts: [] });
    expect(await hasBad()).toBe(false);
  });
});

describe('a file that is not as it should be', () => {
  const good = { version: 1, instruments: [{ ticker: 'KXOLD', drawings: [line('o', 1)] }] };

  it('keeps a damaged file as .bad, uses the backup and tells the page', async () => {
    const damaged: string[] = [
      '{not json',
      '[]',
      JSON.stringify({ version: 2, instruments: [] }),
      JSON.stringify({ version: 1 }),
      JSON.stringify({ version: 1, instruments: {} }),
      JSON.stringify({ version: 1, instruments: [{ ticker: '../x', drawings: [line('d', 1)] }] }),
      JSON.stringify({ version: 1, instruments: [{ ticker: 'KXA', drawings: [] }] }),
      JSON.stringify({ version: 1, instruments: [{ ticker: 'KXA', drawings: [line('d', 1)] }, { ticker: 'KXA', drawings: [line('e', 2)] }] }),
      JSON.stringify({ version: 1, instruments: [{ ticker: 'KXA', drawings: [{ ...line('d', 1), kind: 'circle' }] }] }),
      JSON.stringify({ version: 1, instruments: [{ ticker: 'KXA', drawings: [line('d', 1)], alerts: [{ id: 'a1', drawing: 'gone', condition: 'crossing', trigger: 'once' }] }] }),
      JSON.stringify({ version: 1, instruments: [{ ticker: 'KXA', drawings: [], alerts: [] }] }),
      JSON.stringify({ version: 1, instruments: Array.from({ length: MAX_DRAWN_INSTRUMENTS + 1 }, (_, i) => ({ ticker: `KXI-${i}`, drawings: [line('d', i)] })) }),
    ];
    for (const text of damaged) {
      await tmp.reset();
      await writeFile(file('drawings.json'), text);
      await writeFile(file('drawings.json.bak'), JSON.stringify(good));
      expect(await open().get('KXOLD'), text.slice(0, 60)).toEqual({ drawings: [line('o', 1)], alerts: [], notice: 'restored-from-backup' });
      expect(await hasBad()).toBe(true);
    }
  });

  it('with no backup, a damaged file starts empty, kept as .bad, and the page is told', async () => {
    await writeFile(file('drawings.json'), '{not json');
    expect(await open().get('KXOLD')).toEqual({ drawings: [], alerts: [], notice: 'started-empty' });
    expect(await hasBad()).toBe(true);
  });

  it('a first save leaves a backup, so a main file that then vanishes is noticed, the backup used and the page told; a save ends the news', async () => {
    await open().save('KXBTCPERP', [line('d1', 1)], []);
    await rm(file('drawings.json'));
    const again = open();
    expect(await again.get('KXBTCPERP')).toEqual({ drawings: [line('d1', 1)], alerts: [], notice: 'restored-from-backup' });
    expect(await again.get('KXETHPERP')).toEqual({ drawings: [], alerts: [], notice: 'restored-from-backup' }); // every instrument's, until a save
    await again.save('KXETHPERP', [line('e1', 2)], []);
    expect(await again.get('KXBTCPERP')).toEqual({ drawings: [line('d1', 1)], alerts: [] });
    expect(await open().get('KXBTCPERP')).toEqual({ drawings: [line('d1', 1)], alerts: [] });
  });

  it('refreshes the backups at most once an hour, so the version before is kept', async () => {
    let t = 1_000_000;
    const s = open(() => t);
    const bak = async () => JSON.parse(await readFile(file('drawings.json.bak'), 'utf8')).instruments[0].drawings[0].id;
    await s.save('KXBTCPERP', [line('one', 1)], []); // nothing to rotate: this very version is kept as the first backup
    expect(await bak()).toBe('one');
    t += 60_000;
    await s.save('KXBTCPERP', [line('two', 2)], []); // within the hour: no refresh
    expect(await bak()).toBe('one');
    t += 3_600_000;
    await s.save('KXBTCPERP', [line('three', 3)], []); // an hour on: the file as it was is kept
    expect(await bak()).toBe('two');
    t += 60_000;
    await s.save('KXBTCPERP', [line('four', 4)], []); // within the hour again: the version before the refresh stays the backup
    expect(await bak()).toBe('two');
  });
});
