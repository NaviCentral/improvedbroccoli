/**
 * The ledger export dialog's words and checks (Kenning's decision 66), pure: today's file name, the file names for the ticked formats, the
 * name check and the count line. Dates are the PC's local ones. The rows are the owner's account data: only their count and their
 * times are read here, and nothing is kept.
 */

const pad = (n: number): string => String(n).padStart(2, '0');

/** A date as yyyy-mm-dd in the PC's local time. */
export function localDate(at: Date | number): string {
  const d = typeof at === 'number' ? new Date(at) : at;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The default name: today's local date, yyyy-mm-dd. */
export function todayName(now: Date = new Date()): string {
  return localDate(now);
}

/** The files the ticked formats make, CSV first. */
export function fileNames(name: string, csv: boolean, xlsx: boolean): string[] {
  return [...(csv ? [`${name}.csv`] : []), ...(xlsx ? [`${name}.xlsx`] : [])];
}

// Windows refuses these in a file name; so does any control character, and a name ending in a dot or a space.
const REFUSED = /[\\/:*?"<>|\u0000-\u001f]/;

/** Why a name can't be used, or undefined. Main checks again. */
export function nameProblem(name: string): string | undefined {
  if (name.trim() === '') return 'Give the files a name.';
  if (REFUSED.test(name)) return 'A name can\'t have \\ / : * ? " < > |.';
  if (/[. ]$/.test(name)) return "A name can't end in a dot or a space.";
  return undefined;
}

/** "1,284 rows, from 2026-01-03 to 2026-11-25". */
export function countLine(rows: readonly { tsMs: number }[]): string {
  if (rows.length === 0) return 'The ledger has no rows yet.';
  let lo = rows[0]!.tsMs;
  let hi = lo;
  for (const r of rows) {
    if (r.tsMs < lo) lo = r.tsMs;
    if (r.tsMs > hi) hi = r.tsMs;
  }
  const first = localDate(lo);
  const last = localDate(hi);
  const count = rows.length.toLocaleString('en-US');
  const noun = rows.length === 1 ? 'row' : 'rows';
  return first === last ? `${count} ${noun}, on ${first}` : `${count} ${noun}, from ${first} to ${last}`;
}

/** "Exported 1,284 rows: a.csv, a.xlsx". */
export function exportedLine(count: number, files: readonly string[]): string {
  return `Exported ${count.toLocaleString('en-US')} ${count === 1 ? 'row' : 'rows'}: ${files.join(', ')}`;
}

/** The Form 8949 export's heading and its prefilled name (the records phase's step 5). */
export const form8949Title = (year: number): string => `Export Form 8949 for ${year}`;
export const form8949Name = (year: number): string => `form-8949-${year}`;

/** "12 rows for 2026", then what couldn't be a row and what the lots couldn't square, and where they're listed (the year's problems). */
export function form8949CountLine(rows: number, leftOut: number, problems: number, year: number): string {
  const n = (v: number): string => v.toLocaleString('en-US');
  let line = `${n(rows)} ${rows === 1 ? 'row' : 'rows'} for ${year}`;
  if (leftOut > 0) line += ` · ${n(leftOut)} ${leftOut === 1 ? "lot couldn't be a row" : "lots couldn't be rows"}`;
  if (problems > 0) line += ` · ${n(problems)} ${leftOut > 0 ? 'other ' : ''}${problems === 1 ? 'thing' : 'things'} the lots couldn't square`;
  if (leftOut + problems > 0) line += `; ${leftOut + problems === 1 ? "it's" : "they're"} listed under the year's problems`;
  return line;
}

/** The last part of a path, either slash. */
export function baseName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1);
}
