/**
 * The ledger export's files (Kenning's decision 66): the page sends the rows, main validates the request and writes `<folder>\<name>.csv` and/or
 * `.xlsx`. Electron's parts (the folder picker, Explorer, the folders), the file system, the Excel writer, the clock and the log are passed in, so it is
 * tested in Node (`main.ts` wires the real ones). Every file is written to a temporary name beside its target and renamed over it, so a failed write never
 * leaves half a file; nothing is logged but a row count (never a path or a row), and a refusal never carries the OS's text, which holds the path.
 * The last folder written to is kept in `<userData>/ledger-export.json`.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import writeXlsxFile from 'write-excel-file/node';
import type { ExportCell, ExportSheet, LedgerExportOutcome, LedgerExportRow, LedgerExportRequest } from '@improvedbroccoli/protocol';

export const LEDGER_EXPORT_DEFAULTS_CHANNEL = 'improvedbroccoli:ledger-export:defaults';
export const LEDGER_EXPORT_CHOOSE_FOLDER_CHANNEL = 'improvedbroccoli:ledger-export:choose-folder';
export const LEDGER_EXPORT_WRITE_CHANNEL = 'improvedbroccoli:ledger-export:write';
export const LEDGER_EXPORT_SHOW_CHANNEL = 'improvedbroccoli:ledger-export:show';

/** The most rows one export takes. */
export const MAX_EXPORT_ROWS = 100_000;
const MAX_NAME_LENGTH = 100;
/** Windows' limit on a full path is 260 characters including the end; the temporary name adds about 20 to the target's. */
const MAX_PATH_LENGTH = 230;
const SETTINGS_FILE = 'ledger-export.json';

/** The table's columns, in order (Kenning's decision 66): the same in the CSV and on the Excel sheet. */
export const LEDGER_EXPORT_COLUMNS = [
  'Time (US Eastern)',
  'Time (UTC)',
  'Kind',
  'Market',
  'Side',
  'Action',
  'Count',
  'Price',
  'Amount',
  'Fee',
  'Liquidity',
  'Result',
  'Subaccount',
  'Order ID',
  'ID',
  'Note',
] as const;

/** Column widths on the Excel sheet, in characters, in the order of the columns. */
const COLUMN_WIDTHS = [20, 22, 18, 34, 6, 8, 8, 9, 10, 9, 10, 10, 11, 38, 38, 40];
/** The columns written to Excel as numbers (Count, Price, Amount, Fee). */
const NUMBER_COLUMNS = new Set([6, 7, 8, 9]);
/** Dollars show at least two decimals and up to six on the sheet. */
const MONEY_FORMAT = '0.00####';
const SHEET_NAME = 'Ledger';
/** The Form 8949 export's bounds (Kenning's decision 65): its CSV text, its sheet's rows, a row's cells, a text cell and the column widths. */
const MAX_8949_CSV = 20_000_000;
const MAX_8949_ROWS = MAX_EXPORT_ROWS + 10;
const MAX_8949_CELLS = 20;
const MAX_8949_TEXT = 1000;
const SHEET_NAME_FORBIDDEN = /[[\]:*?/\\]/;

/** A cell and a sheet for the Excel writer: the protocol's own (the ledger's sheet is built here, the Form 8949 one by the core). */
export type XlsxCell = ExportCell;
export type XlsxSheet = ExportSheet;

export interface LedgerExportFs {
  /** What a path is, or null when it doesn't exist. */
  stat(p: string): Promise<{ isDirectory(): boolean } | null>;
  /** The file's text, or null when it can't be read. */
  readText(p: string): Promise<string | null>;
  /** Writes a new file; fails if it exists. */
  writeNew(p: string, data: Uint8Array | string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Removes a file; never throws. */
  remove(p: string): Promise<void>;
}

export interface LedgerExportDeps {
  /** Electron's userData folder: the last export folder is kept there. */
  userDataDir: string;
  /** The owner's Documents folder (may throw: then the user-data folder is the fallback). */
  documentsDir: () => string;
  /** The folder picker starting at `from`; null on cancel. */
  pickFolder: (from: string) => Promise<string | null>;
  /** Explorer, with the file selected. */
  showItem: (p: string) => void;
  fs: LedgerExportFs;
  writeXlsx: (sheet: XlsxSheet) => Promise<Uint8Array>;
  now: () => number;
  /** One fixed line per event; never a path or a row. */
  log: (line: string) => void;
}

export interface LedgerExport {
  defaults(): Promise<{ folder: string } | null>;
  chooseFolder(from: unknown): Promise<string | null>;
  write(request: unknown): Promise<LedgerExportOutcome>;
  showInFolder(p: unknown): void;
}

/** The real file system. */
export const nodeLedgerExportFs: LedgerExportFs = {
  async stat(p) {
    try {
      return await fsp.stat(p);
    } catch {
      return null;
    }
  },
  async readText(p) {
    try {
      return await fsp.readFile(p, 'utf8');
    } catch {
      return null;
    }
  },
  writeNew: (p, data) => fsp.writeFile(p, data, { flag: 'wx' }),
  rename: (from, to) => fsp.rename(from, to),
  async remove(p) {
    try {
      await fsp.rm(p, { force: true });
    } catch {
      // nothing to do
    }
  },
};

/** The real Excel writer (write-excel-file): one sheet, a bold header kept in view. */
export async function writeXlsxWithLibrary(sheet: XlsxSheet): Promise<Uint8Array> {
  const data = sheet.data.map((row) =>
    row.map((cell) => {
      if (cell === null) return null;
      const out: { value: string | number; type: StringConstructor | NumberConstructor; fontWeight?: 'bold'; format?: string } = {
        value: cell.value,
        type: cell.type === 'number' ? Number : String,
      };
      if (cell.bold) out.fontWeight = 'bold';
      if (cell.format) out.format = cell.format;
      return out;
    }),
  );
  return writeXlsxFile(data, { sheet: sheet.sheet, columns: sheet.columnWidths.map((width) => ({ width })), stickyRowsCount: sheet.stickyRows }).toBuffer();
}

// ---- The table -----------------------------------------------------------------------------------

const easternParts = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** yyyy-mm-dd HH:MM:SS in America/New_York (its daylight time included), for a Unix ms time. */
export function easternTime(tsMs: number): string {
  const p: Record<string, string> = {};
  for (const part of easternParts.formatToParts(new Date(Math.floor(tsMs / 1000) * 1000))) p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** ISO 8601 in UTC with a Z, to the second. */
export function utcTime(tsMs: number): string {
  return new Date(Math.floor(tsMs / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/** One row's sixteen texts, in the column order; '' where the field is null. */
export function rowTexts(row: LedgerExportRow): string[] {
  return [
    easternTime(row.tsMs),
    utcTime(row.tsMs),
    row.kind,
    row.market ?? '',
    row.side === null ? '' : row.side.toUpperCase(),
    row.action ?? '',
    row.count ?? '',
    row.price ?? '',
    row.amount ?? '',
    row.fee ?? '',
    row.liquidity ?? '',
    row.result ?? '',
    row.subaccount === null ? '' : String(row.subaccount),
    row.orderId ?? '',
    row.id,
    row.note ?? '',
  ];
}

/** The text columns (Kind, Market, Action, Liquidity, Result, Order ID, ID, Note): a spreadsheet could read a start of = + - @ tab or CR there as a formula. */
const TEXT_COLUMNS = new Set([2, 3, 5, 10, 11, 13, 14, 15]);
const FORMULA_START = /^[=+\-@\t\r]/;

function csvField(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The CSV's text: a byte-order mark (so Excel reads it as UTF-8), the header and the rows, each line ending in CRLF; RFC 4180 quoting; the decimals as given. */
export function buildCsv(rows: readonly LedgerExportRow[]): string {
  const lines: string[] = [LEDGER_EXPORT_COLUMNS.map(csvField).join(',')];
  for (const row of rows) lines.push(rowTexts(row).map((text, i) => csvField(TEXT_COLUMNS.has(i) && FORMULA_START.test(text) ? `'${text}` : text)).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** The Excel sheet: Count, Price, Amount and Fee as numbers from their exact text, everything else as text, null as an empty cell. */
export function buildSheet(rows: readonly LedgerExportRow[]): XlsxSheet {
  const header: XlsxCell[] = LEDGER_EXPORT_COLUMNS.map((name) => ({ value: name, type: 'text', bold: true }));
  const data: XlsxCell[][] = [header];
  for (const row of rows) {
    data.push(
      rowTexts(row).map((text, i): XlsxCell => {
        if (text === '') return null;
        if (NUMBER_COLUMNS.has(i)) return { value: Number(text), type: 'number', ...(i >= 7 ? { format: MONEY_FORMAT } : {}) };
        return { value: text, type: 'text' };
      }),
    );
  }
  return { sheet: SHEET_NAME, data, columnWidths: COLUMN_WIDTHS, stickyRows: 1 };
}

// ---- Validation ----------------------------------------------------------------------------------

const KINDS = new Set(['fill', 'settlement', 'credit', 'deposit', 'withdrawal', 'subaccount-transfer', 'internal-transfer']);
const DECIMAL = /^-?\d{1,18}(\.\d{1,12})?$/;
const RESERVED = /^(con|prn|aux|nul|(com|lpt)[0-9¹²³])$/i;
/** Windows device paths (\\.\ and \\?\); a network share (\\host\share) is not one. */
const DEVICE_PATH = /^\\\\[.?]\\/;
// eslint-disable-next-line no-control-regex
const NAME_FORBIDDEN = /[\\/:*?"<>|\u0000-\u001f\u007f]/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Why a name can't be used, in plain words; null when it can. */
export function nameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || name.length === 0) return 'Give the files a name.';
  if (name.length > MAX_NAME_LENGTH) return `The name is longer than ${MAX_NAME_LENGTH} characters.`;
  if (NAME_FORBIDDEN.test(name)) return 'The name can\'t have any of these: \\ / : * ? " < > |';
  if (name.endsWith('.') || name.endsWith(' ')) return 'The name can\'t end with a dot or a space.';
  if (RESERVED.test((name.split('.')[0] ?? '').trim())) return 'Windows keeps that name for itself; choose another.';
  return null;
}

function nullableText(v: unknown, max: number): boolean {
  return v === null || (typeof v === 'string' && v.length <= max);
}

function nullableDecimal(v: unknown): boolean {
  return v === null || (typeof v === 'string' && DECIMAL.test(v));
}

/** Whether one row from the page has the protocol's fields, each within bounds. */
export function validRow(r: unknown): r is LedgerExportRow {
  if (!isRecord(r)) return false;
  return (
    typeof r.tsMs === 'number' &&
    Number.isFinite(r.tsMs) &&
    r.tsMs >= 0 &&
    r.tsMs <= 8.64e15 &&
    typeof r.kind === 'string' &&
    KINDS.has(r.kind) &&
    nullableText(r.market, 200) &&
    (r.side === null || r.side === 'yes' || r.side === 'no') &&
    (r.action === null || r.action === 'buy' || r.action === 'sell') &&
    nullableDecimal(r.count) &&
    nullableDecimal(r.price) &&
    nullableDecimal(r.amount) &&
    nullableDecimal(r.fee) &&
    (r.liquidity === null || r.liquidity === 'maker' || r.liquidity === 'taker') &&
    nullableText(r.result, 200) &&
    (r.subaccount === null || (typeof r.subaccount === 'number' && Number.isInteger(r.subaccount) && r.subaccount >= 0 && r.subaccount <= 1000)) &&
    nullableText(r.orderId, 200) &&
    typeof r.id === 'string' &&
    r.id.length <= 200 &&
    nullableText(r.note, 1000)
  );
}

function validCell(c: unknown): boolean {
  if (c === null) return true;
  if (!isRecord(c)) return false;
  if (c.bold !== undefined && typeof c.bold !== 'boolean') return false;
  if (c.format !== undefined && c.format !== '0.00') return false;
  if (c.type === 'text') return typeof c.value === 'string' && c.value.length <= MAX_8949_TEXT;
  return c.type === 'number' && typeof c.value === 'number' && Number.isFinite(c.value);
}

/** Whether the Form 8949 part of a request is what the protocol says: its CSV text and its sheet, each within bounds. */
function validForm8949(f: unknown): f is { csv: string; sheet: ExportSheet } {
  if (!isRecord(f) || typeof f.csv !== 'string' || f.csv.length > MAX_8949_CSV) return false;
  const s = f.sheet;
  if (!isRecord(s) || typeof s.sheet !== 'string' || s.sheet.length < 1 || s.sheet.length > 31 || SHEET_NAME_FORBIDDEN.test(s.sheet)) return false;
  if (!Array.isArray(s.data) || s.data.length > MAX_8949_ROWS) return false;
  for (const r of s.data) if (!Array.isArray(r) || r.length > MAX_8949_CELLS || !r.every(validCell)) return false;
  if (!Array.isArray(s.columnWidths) || s.columnWidths.length > 20) return false;
  if (!s.columnWidths.every((w) => typeof w === 'number' && w >= 1 && w <= 100)) return false;
  return typeof s.stickyRows === 'number' && Number.isInteger(s.stickyRows) && s.stickyRows >= 0 && s.stickyRows <= 5;
}

/** The request's own fields (not the folder's state on disk): the reason it is refused, or the request. */
function checkRequest(request: unknown): LedgerExportRequest | string {
  if (!isRecord(request)) return 'The export request was not understood.';
  const { folder, name, csv, xlsx, replace, rows, form8949 } = request;
  if (typeof folder !== 'string' || folder.length === 0 || !path.isAbsolute(folder)) return 'Choose a folder to write to.';
  if (DEVICE_PATH.test(folder)) return 'That folder can\'t be used. Choose another.';
  const np = nameProblem(name);
  if (np) return np;
  if (typeof csv !== 'boolean' || typeof xlsx !== 'boolean' || typeof replace !== 'boolean') return 'The export request was not understood.';
  if (!csv && !xlsx) return 'Choose at least one format.';
  if (!Array.isArray(rows)) return 'The export request was not understood.';
  if (form8949 !== undefined) {
    if (rows.length > 0 || !validForm8949(form8949)) return 'The Form 8949 export was not understood, so nothing was written.';
    return { folder, name: name as string, csv, xlsx, replace, rows: [], form8949 };
  }
  if (rows.length > MAX_EXPORT_ROWS) return `The ledger has more than ${MAX_EXPORT_ROWS.toLocaleString('en-US')} rows; the export can't take that many yet.`;
  for (const r of rows) if (!validRow(r)) return 'A row of the ledger was not understood, so nothing was written.';
  return { folder, name: name as string, csv, xlsx, replace, rows };
}

/** A plain reason for a failed write: never the OS's own text, which holds the path. */
function errorCode(err: unknown): string {
  return isRecord(err) && typeof err.code === 'string' && /^[A-Z0-9_]{1,20}$/.test(err.code) ? err.code : '';
}

function writeFailure(err: unknown): string {
  const code = errorCode(err);
  if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') return 'The files could not be written: the folder may not allow it, or a file of that name is open in another program.';
  if (code === 'ENOSPC') return 'The files could not be written: the disk is full.';
  if (code === 'ENOENT') return 'The files could not be written: the folder is no longer there.';
  return 'The files could not be written.';
}

// ---- The export ----------------------------------------------------------------------------------

export function createLedgerExport(deps: LedgerExportDeps): LedgerExport {
  const { fs, userDataDir } = deps;
  const settingsPath = path.join(userDataDir, SETTINGS_FILE);
  /** The files this session's writes produced: the only paths `showInFolder` acts on. */
  const written = new Set<string>();
  /** The folders this session's `defaults` and `chooseFolder` handed to the page: the only ones `write` writes to. */
  const handedOut = new Set<string>();
  const hand = (folder: string): void => {
    if (path.isAbsolute(folder) && !DEVICE_PATH.test(folder)) handedOut.add(path.resolve(folder));
  };
  let queue: Promise<unknown> = Promise.resolve();

  const isFolder = async (p: string): Promise<boolean> => {
    const s = await fs.stat(p);
    return s !== null && s.isDirectory();
  };

  const documents = (): string => {
    try {
      return deps.documentsDir();
    } catch {
      return userDataDir;
    }
  };

  async function defaults(): Promise<{ folder: string } | null> {
    try {
      const text = await fs.readText(settingsPath);
      if (text !== null) {
        try {
          const saved: unknown = JSON.parse(text);
          if (isRecord(saved) && typeof saved.folder === 'string' && path.isAbsolute(saved.folder) && !DEVICE_PATH.test(saved.folder) && (await isFolder(saved.folder))) {
            hand(saved.folder);
            return { folder: saved.folder };
          }
        } catch {
          // a damaged file: the Documents folder
        }
      }
      const folder = documents();
      hand(folder);
      return { folder };
    } catch {
      return null;
    }
  }

  async function chooseFolder(from: unknown): Promise<string | null> {
    try {
      const start = typeof from === 'string' && path.isAbsolute(from) ? from : documents();
      const picked = await deps.pickFolder(start);
      if (typeof picked !== 'string' || picked.length === 0) return null;
      hand(picked);
      return picked;
    } catch {
      return null;
    }
  }

  async function rememberFolder(folder: string): Promise<void> {
    const tmp = `${settingsPath}.${deps.now()}.tmp`;
    try {
      await fs.writeNew(tmp, JSON.stringify({ folder }));
      await fs.rename(tmp, settingsPath);
    } catch {
      await fs.remove(tmp); // the next export starts in the Documents folder: nothing more to do
    }
  }

  /** One export at a time: two overlapping ones could both pass the exists check. */
  function write(raw: unknown): Promise<LedgerExportOutcome> {
    const run = queue.then(() => writeNow(raw));
    queue = run.catch(() => undefined);
    return run;
  }

  async function writeNow(raw: unknown): Promise<LedgerExportOutcome> {
    const temps: string[] = [];
    const renamed: string[] = [];
    let renaming = '';
    let files: string[] = [];
    let rowCount = 0;
    let is8949 = false;
    try {
      const request = checkRequest(raw);
      if (typeof request === 'string') return { kind: 'refused', reason: request };
      if (!handedOut.has(path.resolve(request.folder))) return { kind: 'refused', reason: 'Choose the folder with Browse…' };
      if (!(await isFolder(request.folder))) return { kind: 'refused', reason: 'That folder is not there. Choose another.' };

      const targets: { file: string; make: () => Promise<Uint8Array | string> }[] = [];
      const file8949 = request.form8949;
      if (request.csv) targets.push({ file: path.join(request.folder, `${request.name}.csv`), make: async () => (file8949 ? file8949.csv : buildCsv(request.rows)) });
      if (request.xlsx) targets.push({ file: path.join(request.folder, `${request.name}.xlsx`), make: () => deps.writeXlsx(file8949 ? file8949.sheet : buildSheet(request.rows)) });
      const stamp = deps.now();
      const tmpFor = (file: string): string => `${file}.${stamp}.tmp`;
      if (targets.some((t) => tmpFor(t.file).length > MAX_PATH_LENGTH)) return { kind: 'refused', reason: 'The folder path and the name are too long together. Shorten one.' };

      const existing: string[] = [];
      for (const t of targets) {
        const s = await fs.stat(t.file);
        if (s === null) continue;
        if (s.isDirectory()) return { kind: 'refused', reason: 'A folder has the name of one of the files. Choose another name.' };
        existing.push(t.file);
      }
      if (existing.length > 0 && !request.replace) return { kind: 'exists', files: existing };

      // Every file is written whole beside its target first; only then is any renamed over its target.
      for (const t of targets) {
        const tmp = tmpFor(t.file);
        const data = await t.make();
        try {
          await fs.writeNew(tmp, data);
        } catch (err) {
          if (errorCode(err) !== 'EEXIST') temps.push(tmp); // a clash is another file, never ours to remove
          throw err;
        }
        temps.push(tmp);
      }
      for (const t of targets) {
        renaming = t.file;
        await fs.rename(tmpFor(t.file), t.file);
        renamed.push(t.file);
      }
      renaming = '';
      for (const f of renamed) written.add(f);
      files = [...renamed];
      rowCount = request.rows.length;
      is8949 = request.form8949 !== undefined;
      await rememberFolder(request.folder);
    } catch (err) {
      for (const tmp of temps) await fs.remove(tmp);
      for (const f of renamed) written.add(f);
      const code = errorCode(err);
      try {
        deps.log(`ledger: the ledger export failed${code ? ` (${code})` : ''}`);
      } catch {
        // a logger that throws must not change the answer
      }
      if (renamed.length > 0 && renaming !== '') {
        const done = renamed.map((f) => path.basename(f)).join(' and ');
        return { kind: 'refused', reason: `${done} was written; ${path.basename(renaming)} could not be (it may be open in another program).` };
      }
      return { kind: 'refused', reason: writeFailure(err) };
    }
    try {
      deps.log(is8949 ? 'ledger: Form 8949 is exported' : `ledger: the ledger is exported (${rowCount} rows)`);
    } catch {
      // a logger that throws must not turn a written export into a refusal
    }
    return { kind: 'written', files };
  }

  function showInFolder(p: unknown): void {
    try {
      if (typeof p === 'string' && written.has(p)) deps.showItem(p);
    } catch {
      // Explorer could not be opened: nothing more to do
    }
  }

  return { defaults, chooseFolder, write, showInFolder };
}

// ---- IPC -----------------------------------------------------------------------------------------

export interface LedgerExportHandlerDeps<E> {
  /** `ipcMain.handle`. */
  handle: (channel: string, listener: (event: E, ...args: unknown[]) => unknown) => void;
  /** The sender check (see `isTrustedMainEvent` in `url-guard.ts`). */
  isTrusted: (event: E) => boolean;
  ledgerExport: LedgerExport;
}

/** Registers the four handlers behind `window.improvedbroccoli.ledgerExport`; each answers only the main window's page (null, a refusal or nothing otherwise). */
export function registerLedgerExportHandlers<E>({ handle, isTrusted, ledgerExport }: LedgerExportHandlerDeps<E>): void {
  handle(LEDGER_EXPORT_DEFAULTS_CHANNEL, (e) => (isTrusted(e) ? ledgerExport.defaults() : null));
  handle(LEDGER_EXPORT_CHOOSE_FOLDER_CHANNEL, (e, from) => (isTrusted(e) ? ledgerExport.chooseFolder(from) : null));
  handle(LEDGER_EXPORT_WRITE_CHANNEL, (e, request): LedgerExportOutcome | Promise<LedgerExportOutcome> =>
    isTrusted(e) ? ledgerExport.write(request) : { kind: 'refused', reason: 'The export was not accepted.' },
  );
  handle(LEDGER_EXPORT_SHOW_CHANNEL, (e, p) => {
    if (isTrusted(e)) ledgerExport.showInFolder(p);
  });
}
