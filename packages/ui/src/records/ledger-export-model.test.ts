import { describe, expect, it } from 'vitest';
import { baseName, countLine, exportedLine, fileNames, form8949CountLine, form8949Name, form8949Title, localDate, nameProblem, todayName } from './ledger-export-model';

describe('the ledger export dialog', () => {
  it('names the files by the local date', () => {
    expect(todayName(new Date(2026, 10, 5, 23, 59))).toBe('2026-11-05');
    expect(localDate(new Date(2026, 0, 3).getTime())).toBe('2026-01-03');
  });

  it('adds each ticked format\'s extension', () => {
    expect(fileNames('a', true, true)).toEqual(['a.csv', 'a.xlsx']);
    expect(fileNames('a', false, true)).toEqual(['a.xlsx']);
    expect(fileNames('a', true, false)).toEqual(['a.csv']);
  });

  it('refuses a name Windows would', () => {
    expect(nameProblem('2026-11-25')).toBeUndefined();
    expect(nameProblem('')).toBeDefined();
    expect(nameProblem('  ')).toBeDefined();
    for (const c of ['\\', '/', ':', '*', '?', '"', '<', '>', '|']) expect(nameProblem(`a${c}b`)).toBeDefined();
    expect(nameProblem('a.')).toBeDefined();
  });

  it('says how many rows and from when to when', () => {
    const rows = Array.from({ length: 1284 }, (_, i) => ({ tsMs: new Date(2026, 0, 3 + (i % 2) * 326, 12).getTime() }));
    expect(countLine(rows)).toBe(`1,284 rows, from ${localDate(rows[0]!.tsMs)} to ${localDate(rows[1]!.tsMs)}`);
    expect(countLine([{ tsMs: new Date(2026, 5, 1, 12).getTime() }])).toBe('1 row, on 2026-06-01');
    expect(countLine([])).toBe('The ledger has no rows yet.');
  });

  it('words the Form 8949 export', () => {
    expect([form8949Title(2026), form8949Name(2026)]).toEqual(['Export Form 8949 for 2026', 'form-8949-2026']);
    expect(form8949CountLine(12, 0, 0, 2026)).toBe('12 rows for 2026');
    expect(form8949CountLine(1, 1, 0, 2026)).toBe("1 row for 2026 · 1 lot couldn't be a row; it's listed under the year's problems");
    expect(form8949CountLine(0, 2, 0, 2026)).toBe("0 rows for 2026 · 2 lots couldn't be rows; they're listed under the year's problems");
    expect(form8949CountLine(12, 0, 1, 2026)).toBe("12 rows for 2026 · 1 thing the lots couldn't square; it's listed under the year's problems");
    expect(form8949CountLine(12, 1, 2, 2026)).toBe("12 rows for 2026 · 1 lot couldn't be a row · 2 other things the lots couldn't square; they're listed under the year's problems");
  });

  it('words the result and shortens a path', () => {
    expect(exportedLine(1284, ['a.csv', 'a.xlsx'])).toBe('Exported 1,284 rows: a.csv, a.xlsx');
    expect(baseName('C:\\Users\\x\\Documents\\a.csv')).toBe('a.csv');
  });
});
