import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LedgerExportOutcome, LedgerExportRow } from '@improvedbroccoli/protocol';
import {
  buildCsv,
  buildSheet,
  createLedgerExport,
  easternTime,
  nodeLedgerExportFs,
  registerLedgerExportHandlers,
  writeXlsxWithLibrary,
  type LedgerExportDeps,
  type XlsxSheet,
} from './ledger-export';

// Synthetic rows only. Files go in a fresh folder under the OS's temp folder, deleted after each test.

const row = (over: Partial<LedgerExportRow> = {}): LedgerExportRow => ({
  tsMs: Date.UTC(2026, 0, 15, 17, 30, 5),
  kind: 'fill',
  market: 'KXTEST-26JAN15-T50',
  side: 'yes',
  action: 'buy',
  count: '3',
  price: '0.42',
  amount: '1.26',
  fee: '0.03',
  liquidity: 'taker',
  result: null,
  subaccount: 0,
  orderId: 'order-1',
  id: 'fill-1',
  note: null,
  ...over,
});

let tmp: string;
let documents: string;
let userData: string;
let logs: string[];
let shown: string[];
let xlsxSheets: XlsxSheet[];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'improvedbroccoli-ledger-export-'));
  documents = path.join(tmp, 'Documents');
  userData = path.join(tmp, 'userData');
  fs.mkdirSync(documents);
  fs.mkdirSync(userData);
  logs = [];
  shown = [];
  xlsxSheets = [];
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function make(over: Partial<LedgerExportDeps> = {}) {
  return createLedgerExport({
    userDataDir: userData,
    documentsDir: () => documents,
    pickFolder: async () => null,
    showItem: (p) => shown.push(p),
    fs: nodeLedgerExportFs,
    writeXlsx: async (sheet) => {
      xlsxSheets.push(sheet);
      return Buffer.from('PK\u0003\u0004fake');
    },
    now: () => 1_000,
    log: (line) => logs.push(line),
    ...over,
  });
}

/** A session that has been handed `folder` (by the folder picker), as the page's dialog does before it writes. */
async function ready(folder = documents, over: Partial<LedgerExportDeps> = {}) {
  const ex = make({ pickFolder: async () => folder, ...over });
  await ex.chooseFolder(null);
  return ex;
}

const request = (over: Record<string, unknown> = {}) => ({ folder: documents, name: '2026-11-25', csv: true, xlsx: false, replace: false, rows: [row()], ...over });
const refusal = (o: LedgerExportOutcome): string => (o.kind === 'refused' ? o.reason : `not refused: ${o.kind}`);

describe('what is refused', () => {
  it.each([
    ['an empty name', ''],
    ['a name over 100 characters', 'a'.repeat(101)],
    ['a backslash', 'a\\b'],
    ['a slash', 'a/b'],
    ['a colon', 'a:b'],
    ['an asterisk', 'a*b'],
    ['a question mark', 'a?b'],
    ['a quote', 'a"b'],
    ['an angle bracket', 'a<b'],
    ['a pipe', 'a|b'],
    ['a control character', 'a\u0007b'],
    ['a trailing dot', 'ledger.'],
    ['a trailing space', 'ledger '],
    ['CON', 'CON'],
    ['nul in lower case', 'nul'],
    ['COM1 with a suffix', 'com1.backup'],
    ['COM0', 'COM0'],
    ['LPT0', 'lpt0'],
    ['a superscript COM', 'COM\u00b9'],
  ])('a name with %s', async (_what, name) => {
    const out = await (await ready()).write(request({ name }));
    expect(out.kind).toBe('refused');
    expect(fs.readdirSync(documents)).toEqual([]);
  });

  it('a name of exactly 100 characters is fine', async () => {
    expect((await (await ready()).write(request({ name: 'a'.repeat(100) }))).kind).toBe('written');
  });

  it('a folder that is relative, missing or a file', async () => {
    const aFile = path.join(tmp, 'a-file');
    fs.writeFileSync(aFile, 'x');
    for (const folder of ['relative\\dir', path.join(tmp, 'nope'), aFile, '']) {
      const out = await (await ready(folder)).write(request({ folder }));
      expect(out.kind, folder).toBe('refused');
    }
  });

  it('no format chosen', async () => {
    expect(refusal(await (await ready()).write(request({ csv: false, xlsx: false })))).toMatch(/at least one format/);
  });

  it('rows that are not an array, too many, or malformed', async () => {
    const ex = await ready();
    expect((await ex.write(request({ rows: 'x' }))).kind).toBe('refused');
    expect(refusal(await ex.write(request({ rows: new Array(100_001).fill(row()) })))).toBe("The ledger has more than 100,000 rows; the export can't take that many yet.");
    expect((await ex.write(request({ rows: [row({ result: 'x'.repeat(201) })] }))).kind).toBe('refused');
    expect((await ex.write(request({ rows: [row({ kind: 'bogus' as never })] }))).kind).toBe('refused');
    expect((await ex.write(request({ rows: [row({ count: 'abc' })] }))).kind).toBe('refused');
    expect((await ex.write(request({ rows: [row({ note: 'x'.repeat(1001) })] }))).kind).toBe('refused');
    expect((await ex.write(request({ rows: [{ ...row(), extraNull: null, tsMs: Number.NaN }] }))).kind).toBe('refused');
    expect((await ex.write(null)).kind).toBe('refused');
    expect(fs.readdirSync(documents)).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('a write that fails refuses in plain words with no path, leaves nothing behind and logs a fixed line', async () => {
    const failing = { ...nodeLedgerExportFs, rename: async () => Promise.reject(Object.assign(new Error(`EPERM: ${documents}\\secret`), { code: 'EPERM' })) };
    const out = await (await ready(documents, { fs: failing })).write(request({ csv: true, xlsx: true }));
    expect(out.kind).toBe('refused');
    expect(refusal(out)).not.toContain(documents);
    expect(fs.readdirSync(documents)).toEqual([]);
    expect(logs).toEqual(['ledger: the ledger export failed (EPERM)']);
  });

  it('a folder the page was not handed, or a device path', async () => {
    const other = path.join(tmp, 'Elsewhere');
    fs.mkdirSync(other);
    const ex = await ready();
    expect(refusal(await ex.write(request({ folder: other })))).toMatch(/Browse/);
    expect(refusal(await make().write(request()))).toMatch(/Browse/); // nothing handed out yet
    for (const folder of ['\\\\.\\C:', '\\\\?\\C:\\Windows']) {
      expect(refusal(await (await ready(folder)).write(request({ folder })))).toMatch(/can't be used/);
    }
    expect(fs.readdirSync(other)).toEqual([]);
  });
});

describe('writing and replacing', () => {
  it('writes each format under its extension and logs only the count', async () => {
    const out = await (await ready()).write(request({ csv: true, xlsx: true, rows: [row(), row({ id: 'fill-2' })] }));
    expect(out).toEqual({ kind: 'written', files: [path.join(documents, '2026-11-25.csv'), path.join(documents, '2026-11-25.xlsx')] });
    expect(fs.readdirSync(documents).sort()).toEqual(['2026-11-25.csv', '2026-11-25.xlsx']);
    expect(logs).toEqual(['ledger: the ledger is exported (2 rows)']);
  });

  it('reports an existing file and writes nothing, even of the other format, unless replace is on', async () => {
    const csv = path.join(documents, '2026-11-25.csv');
    fs.writeFileSync(csv, 'old');
    const out = await (await ready()).write(request({ csv: true, xlsx: true }));
    expect(out).toEqual({ kind: 'exists', files: [csv] });
    expect(fs.readFileSync(csv, 'utf8')).toBe('old');
    expect(fs.readdirSync(documents)).toEqual(['2026-11-25.csv']);
  });

  it('runs overlapping exports one at a time: the second sees the first one\'s file', async () => {
    const slow = await ready(documents, {
      writeXlsx: async () => {
        await new Promise((r) => setTimeout(r, 20));
        return Buffer.from('PK');
      },
    });
    const [a, b] = await Promise.all([slow.write(request({ csv: false, xlsx: true })), slow.write(request({ csv: false, xlsx: true }))]);
    expect([a.kind, b.kind]).toEqual(['written', 'exists']);
  });

  it('never removes a temporary file it did not create', async () => {
    const theirs = path.join(documents, '2026-11-25.csv.1000.tmp');
    fs.writeFileSync(theirs, 'theirs');
    const out = await (await ready()).write(request());
    expect(out.kind).toBe('refused');
    expect(fs.readFileSync(theirs, 'utf8')).toBe('theirs');
  });

  it('names the file already written when a later rename fails', async () => {
    const failing = {
      ...nodeLedgerExportFs,
      rename: (from: string, to: string) => (to.endsWith('.xlsx') ? Promise.reject(Object.assign(new Error(`EBUSY ${to}`), { code: 'EBUSY' })) : nodeLedgerExportFs.rename(from, to)),
    };
    const out = await (await ready(documents, { fs: failing })).write(request({ csv: true, xlsx: true }));
    expect(refusal(out)).toBe('2026-11-25.csv was written; 2026-11-25.xlsx could not be (it may be open in another program).');
    expect(fs.readdirSync(documents)).toEqual(['2026-11-25.csv']);
    expect(logs).toEqual(['ledger: the ledger export failed (EBUSY)']);
  });

  it('is still written when the logger throws', async () => {
    const throwing = () => {
      throw new Error('log');
    };
    expect((await (await ready(documents, { log: throwing })).write(request())).kind).toBe('written');
  });

  it('replaces the existing file when replace is on, leaving no temporary file', async () => {
    const csv = path.join(documents, '2026-11-25.csv');
    fs.writeFileSync(csv, 'old');
    const out = await (await ready()).write(request({ replace: true }));
    expect(out.kind).toBe('written');
    expect(fs.readFileSync(csv, 'utf8')).toBe(buildCsv([row()]));
    expect(fs.readdirSync(documents)).toEqual(['2026-11-25.csv']);
  });

  it('refuses when a folder has the name of a target', async () => {
    fs.mkdirSync(path.join(documents, '2026-11-25.csv'));
    expect((await (await ready()).write(request({ replace: true }))).kind).toBe('refused');
  });
});

describe('the CSV', () => {
  it('is exact: a byte-order mark, CRLF lines, quoting, and the Eastern time across a daylight-time date', () => {
    const winter = row({ note: 'plain' });
    const summer = row({ tsMs: Date.UTC(2026, 6, 15, 17, 30, 5, 999), side: 'no', action: 'sell', market: 'KX,"Q"', note: 'line1\nline2', price: null, subaccount: null, orderId: null, liquidity: null });
    const csv = buildCsv([winter, summer]);
    expect(csv).toBe(
      '\uFEFF' +
        'Time (US Eastern),Time (UTC),Kind,Market,Side,Action,Count,Price,Amount,Fee,Liquidity,Result,Subaccount,Order ID,ID,Note\r\n' +
        '2026-01-15 12:30:05,2026-01-15T17:30:05Z,fill,KXTEST-26JAN15-T50,YES,buy,3,0.42,1.26,0.03,taker,,0,order-1,fill-1,plain\r\n' +
        '2026-07-15 13:30:05,2026-07-15T17:30:05Z,fill,"KX,""Q""",NO,sell,3,,1.26,0.03,,,,,fill-1,"line1\nline2"\r\n',
    );
    expect(Buffer.from(csv, 'utf8').subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  });

  it('puts an apostrophe before a formula start in the text columns only', () => {
    const csv = buildCsv([row({ market: '=1+1', note: '@x', orderId: '+7', id: '-5', result: '\tno', amount: '-1.26', fee: '-0.03' })]);
    const line = csv.split('\r\n')[1]!;
    expect(line).toContain(",'=1+1,");
    expect(line).toContain(",'+7,'-5,");
    expect(line).toMatch(/,'@x$/);
    expect(line).toContain(",'\tno,");
    expect(line).toContain(',-1.26,-0.03,');
  });

  it('shifts the Eastern time at the daylight-time change (2026-03-08, 07:00 UTC)', () => {
    expect(easternTime(Date.UTC(2026, 2, 8, 6, 59, 59))).toBe('2026-03-08 01:59:59');
    expect(easternTime(Date.UTC(2026, 2, 8, 7, 0, 0))).toBe('2026-03-08 03:00:00');
  });

  it('is what the file holds', async () => {
    await (await ready()).write(request({ rows: [row(), row({ id: 'f2' })] }));
    expect(fs.readFileSync(path.join(documents, '2026-11-25.csv'), 'utf8')).toBe(buildCsv([row(), row({ id: 'f2' })]));
  });
});

describe('the Excel file', () => {
  it('has one sheet "Ledger", a bold header, numbers from the exact text, times as text and null as empty', () => {
    const sheet = buildSheet([row({ price: null, count: '2.5', amount: '0.100000' })]);
    expect(sheet.sheet).toBe('Ledger');
    expect(sheet.stickyRows).toBe(1);
    expect(sheet.columnWidths).toHaveLength(16);
    expect(sheet.data[0]).toHaveLength(16);
    expect(sheet.data[0]?.every((c) => c !== null && c.bold === true && c.type === 'text')).toBe(true);
    expect(sheet.data[0]?.[0]).toMatchObject({ value: 'Time (US Eastern)' });
    const r = sheet.data[1]!;
    expect(r[0]).toEqual({ value: '2026-01-15 12:30:05', type: 'text' });
    expect(r[1]).toEqual({ value: '2026-01-15T17:30:05Z', type: 'text' });
    expect(r[4]).toEqual({ value: 'YES', type: 'text' });
    expect(r[6]).toEqual({ value: 2.5, type: 'number' });
    expect(r[7]).toBeNull();
    expect(r[8]).toMatchObject({ value: 0.1, type: 'number' });
    expect(r[9]).toMatchObject({ value: 0.03, type: 'number' });
    expect(r[11]).toBeNull();
    expect(r[12]).toEqual({ value: '0', type: 'text' });
  });

  it('is written through the injected writer, as the same table', async () => {
    const out = await (await ready()).write(request({ csv: false, xlsx: true }));
    expect(out.kind).toBe('written');
    expect(xlsxSheets).toEqual([buildSheet([row()])]);
    expect(fs.readFileSync(path.join(documents, '2026-11-25.xlsx')).subarray(0, 4)).toEqual(Buffer.from('PK\u0003\u0004'));
  });

  it('is a real zip from the real writer', async () => {
    const out = await (await ready(documents, { writeXlsx: writeXlsxWithLibrary })).write(request({ csv: false, xlsx: true, rows: [row(), row({ kind: 'deposit', market: null, side: null, action: null, count: null, price: null, amount: '100.00', id: 'd1' })] }));
    expect(out.kind).toBe('written');
    const bytes = fs.readFileSync(path.join(documents, '2026-11-25.xlsx'));
    expect([...bytes.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(bytes.length).toBeGreaterThan(1000);
  });

  it('writes a Form 8949-shaped sheet through the real writer: a bold header, a money number, an empty row, null cells, a bold total', async () => {
    const sheet: XlsxSheet = {
      sheet: 'Form 8949 2026',
      data: [
        [{ value: '(d) Proceeds', type: 'text', bold: true }, { value: 'Box', type: 'text', bold: true }],
        [{ value: 0, type: 'number', format: '0.00' }, null],
        [],
        [{ value: 'Total: 1 lot', type: 'text', bold: true }, { value: 3, type: 'number' }],
      ],
      columnWidths: [14, 5],
      stickyRows: 1,
    };
    const out = await (await ready(documents, { writeXlsx: writeXlsxWithLibrary })).write(request({ csv: false, xlsx: true, rows: [], form8949: { csv: 'a\r\n', sheet } }));
    expect(out.kind).toBe('written');
  });
});

describe('the Form 8949 export', () => {
  const sheet: XlsxSheet = { sheet: 'Form 8949 2026', data: [[{ value: 'h', type: 'text', bold: true }], [{ value: 1.5, type: 'number', format: '0.00' }, null], []], columnWidths: [10], stickyRows: 1 };
  const f8949 = { csv: '\uFEFFa,b\r\n', sheet };
  const words = 'The Form 8949 export was not understood, so nothing was written.';

  it('writes the given CSV text and passes the given sheet to the writer', async () => {
    const out = await (await ready()).write(request({ xlsx: true, rows: [], form8949: f8949 }));
    expect(out.kind).toBe('written');
    expect(fs.readFileSync(path.join(documents, '2026-11-25.csv'), 'utf8')).toBe(f8949.csv);
    expect(xlsxSheets).toEqual([sheet]);
    expect(logs).toEqual(['ledger: Form 8949 is exported']);
  });

  it('refuses a bad sheet, or rows beside it, and writes nothing', async () => {
    const ex = await ready();
    const bad = { ...sheet, data: [[{ value: 'x'.repeat(1001), type: 'text' }]] };
    expect(refusal(await ex.write(request({ rows: [], form8949: { ...f8949, sheet: bad } })))).toBe(words);
    // The ledger export's own money format is main's, never the page's: a Form 8949 cell carrying it is refused.
    expect(refusal(await ex.write(request({ rows: [], form8949: { ...f8949, sheet: { ...sheet, data: [[{ value: 1, type: 'number', format: '0.00####' }]] } } })))).toBe(words);
    expect(refusal(await ex.write(request({ form8949: f8949 })))).toBe(words);
    expect(fs.readdirSync(documents)).toEqual([]);
    expect(logs).toEqual([]);
  });
});

describe('the last folder', () => {
  it('starts in Documents, then in the last folder written to, kept in the user-data folder', async () => {
    const other = path.join(tmp, 'Elsewhere');
    fs.mkdirSync(other);
    expect(await make().defaults()).toEqual({ folder: documents });
    await (await ready(other)).write(request({ folder: other }));
    expect(JSON.parse(fs.readFileSync(path.join(userData, 'ledger-export.json'), 'utf8'))).toEqual({ folder: other });
    expect(await make().defaults()).toEqual({ folder: other });
  });

  it('falls back to Documents when the file is damaged or the folder is gone', async () => {
    const gone = path.join(tmp, 'Gone');
    fs.mkdirSync(gone);
    await (await ready(gone)).write(request({ folder: gone }));
    fs.rmSync(gone, { recursive: true });
    expect(await make().defaults()).toEqual({ folder: documents });
    fs.writeFileSync(path.join(userData, 'ledger-export.json'), '{ not json');
    expect(await make().defaults()).toEqual({ folder: documents });
    fs.writeFileSync(path.join(userData, 'ledger-export.json'), JSON.stringify({ folder: 'relative' }));
    expect(await make().defaults()).toEqual({ folder: documents });
  });

  it('does not keep a folder after a refused or an unwritten export', async () => {
    const ex = await ready();
    await ex.write(request({ name: 'bad:name' }));
    fs.writeFileSync(path.join(documents, '2026-11-25.csv'), 'x');
    await ex.write(request());
    expect(fs.existsSync(path.join(userData, 'ledger-export.json'))).toBe(false);
  });

  it('chooseFolder starts at the folder given (else Documents) and answers null on cancel', async () => {
    const starts: string[] = [];
    const ex = make({ pickFolder: async (from) => (starts.push(from), from === documents ? null : path.join(tmp, 'picked')) });
    expect(await ex.chooseFolder(documents)).toBeNull();
    expect(await ex.chooseFolder(userData)).toBe(path.join(tmp, 'picked'));
    expect(await ex.chooseFolder(42)).toBeNull(); // not a path: starts in Documents, which this fake cancels
    expect(starts).toEqual([documents, userData, documents]);
  });
});

describe('showInFolder', () => {
  it('shows a file this session wrote and ignores any other path', async () => {
    const ex = await ready();
    const out = await ex.write(request());
    if (out.kind !== 'written') throw new Error('not written');
    ex.showInFolder(path.join(documents, 'other.csv'));
    ex.showInFolder('C:\\Windows\\System32\\cmd.exe');
    ex.showInFolder(42);
    expect(shown).toEqual([]);
    ex.showInFolder(out.files[0]);
    expect(shown).toEqual([out.files[0]]);
    // Another instance (another session) knows nothing of it.
    make().showInFolder(out.files[0]);
    expect(shown).toHaveLength(1);
  });
});

describe('the handlers', () => {
  it('answer only a trusted sender', async () => {
    const handlers = new Map<string, (e: { ok: boolean }, ...a: unknown[]) => unknown>();
    registerLedgerExportHandlers<{ ok: boolean }>({ handle: (c, l) => handlers.set(c, l), isTrusted: (e) => e.ok, ledgerExport: make() });
    expect([...handlers.keys()].sort()).toEqual(['improvedbroccoli:ledger-export:choose-folder', 'improvedbroccoli:ledger-export:defaults', 'improvedbroccoli:ledger-export:show', 'improvedbroccoli:ledger-export:write']);
    const bad = { ok: false };
    const good = { ok: true };
    expect(await handlers.get('improvedbroccoli:ledger-export:defaults')!(bad)).toBeNull();
    expect(await handlers.get('improvedbroccoli:ledger-export:defaults')!(good)).toEqual({ folder: documents });
    expect(await handlers.get('improvedbroccoli:ledger-export:choose-folder')!(bad, documents)).toBeNull();
    expect((await handlers.get('improvedbroccoli:ledger-export:write')!(bad, request())) as LedgerExportOutcome).toMatchObject({ kind: 'refused' });
    expect(fs.readdirSync(documents)).toEqual([]);
    expect(((await handlers.get('improvedbroccoli:ledger-export:write')!(good, request())) as LedgerExportOutcome).kind).toBe('written');
  });
});
