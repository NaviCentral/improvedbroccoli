/**
 * Each series' resolution: how finely its measure is reported.
 *
 * The values are the owner's own work from public facts (contract terms, settlement sources), kept in a reviewed file in the
 * repo and changed only by commit, the same on both workstations. `series-resolutions.json` holds Kalshi's series; the fake's
 * (`KXSYN…`) are in `synthetic-resolutions.json`, added only when the core runs against the simulated Kalshi (`IMPROVEDBROCCOLI_SYNTHETIC=1`), so no invented ticker sits in the real list.
 *
 * A file is all or nothing: any other key, a duplicate entry or a value that fails its rule makes the whole file invalid, and
 * then no series has a resolution, so no event is proven, and `problems` says why. A unit test reads the committed files, so an
 * invalid one fails CI before it can ship. Pure: the files are bundled with the core, and nothing here reads a file or a clock.
 */
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import seriesResolutionsJson from './series-resolutions.json';
import syntheticResolutionsJson from './synthetic-resolutions.json';

/** One entry of a resolutions file, read and checked. */
export interface ResolutionEntry {
  /** The series ticker this entry names exactly; null for a `pattern` entry. */
  series: string | null;
  /** A series-ticker prefix and, last, an optional `*`; null for a `series` entry. Without the `*` it matches only that ticker. */
  pattern: string | null;
  /** The resolution, exact and greater than 0. */
  resolution: ExactDecimal;
  /** The resolution as the file writes it (`"0.01"`). */
  resolutionText: string;
  unit: string | null;
  /** Where the resolution came from (terms, settlement source, the passage). */
  source: string;
  /** The date it was checked, `YYYY-MM-DD`. */
  checked: string;
  note: string | null;
}

/** A resolutions file, read: every entry, or why the whole file is invalid. */
export type Resolutions = { valid: true; entries: readonly ResolutionEntry[] } | { valid: false; problems: readonly string[] };

/** A series ticker. */
const SERIES = /^[A-Z0-9][A-Z0-9_-]*$/;
/** A series-ticker prefix with, last, an optional `*`. */
const PATTERN = /^[A-Z0-9][A-Z0-9_-]*\*?$/;
/** A plain decimal: no sign, no exponent, no leading zero (`"01"`). Greater than 0 is checked separately. */
const RESOLUTION = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_SOURCE = 500;

const FILE_KEYS = new Set(['version', 'entries']);
const ENTRY_KEYS = new Set(['series', 'pattern', 'resolution', 'unit', 'source', 'checked', 'note']);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A real calendar date written `YYYY-MM-DD`. */
function isDate(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = DATE.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/**
 * The key two entries collide on: a `series` and a pattern without `*` both name one ticker exactly, so they share a key
 * (this module's fail-safe reading of "two entries for one series"); a pattern with `*` is keyed by its prefix.
 */
function keyOf(e: ResolutionEntry): string {
  if (e.series !== null) return `exact:${e.series}`;
  const p = e.pattern ?? '';
  return p.endsWith('*') ? `prefix:${p.slice(0, -1)}` : `exact:${p}`;
}

/** Reads one entry, or adds why it fails to `problems`. */
function readEntry(raw: unknown, at: string, problems: string[]): ResolutionEntry | null {
  if (!isObject(raw)) {
    problems.push(`${at}: not an object`);
    return null;
  }
  const before = problems.length;
  for (const k of Object.keys(raw)) if (!ENTRY_KEYS.has(k)) problems.push(`${at}: unknown key "${k}"`);

  const hasSeries = 'series' in raw;
  const hasPattern = 'pattern' in raw;
  if (hasSeries === hasPattern) problems.push(`${at}: needs exactly one of "series" and "pattern"`);
  if (hasSeries && (typeof raw.series !== 'string' || !SERIES.test(raw.series))) problems.push(`${at}.series: not a series ticker`);
  if (hasPattern && (typeof raw.pattern !== 'string' || !PATTERN.test(raw.pattern))) problems.push(`${at}.pattern: not a ticker prefix with an optional "*" last`);

  const text = raw.resolution;
  const resolution = typeof text === 'string' && RESOLUTION.test(text) ? parseExactDecimal(text) : null;
  if (resolution === null) problems.push(`${at}.resolution: not a plain decimal`);
  else if (resolution.units <= 0n) problems.push(`${at}.resolution: must be greater than 0`);

  const source = raw.source;
  if (typeof source !== 'string' || source.trim() === '') problems.push(`${at}.source: missing or empty`);
  else if ([...source].length > MAX_SOURCE) problems.push(`${at}.source: longer than ${MAX_SOURCE} characters`);
  if (!isDate(raw.checked)) problems.push(`${at}.checked: not a date (YYYY-MM-DD)`);
  for (const k of ['unit', 'note'] as const) if (k in raw && typeof raw[k] !== 'string') problems.push(`${at}.${k}: not text`);

  if (problems.length > before || resolution === null) return null;
  return {
    series: hasSeries ? (raw.series as string) : null,
    pattern: hasPattern ? (raw.pattern as string) : null,
    resolution,
    resolutionText: text as string,
    unit: typeof raw.unit === 'string' ? raw.unit : null,
    source: source as string,
    checked: raw.checked as string,
    note: typeof raw.note === 'string' ? raw.note : null,
  };
}

/** Adds a problem for each entry whose key an earlier entry already has. */
function findDuplicates(entries: readonly ResolutionEntry[], problems: string[], where = 'entries'): void {
  const seen = new Set<string>();
  for (const e of entries) {
    const key = keyOf(e);
    if (seen.has(key)) problems.push(`${where}: more than one entry for ${e.series ?? e.pattern}`);
    seen.add(key);
  }
}

/** Reads a resolutions file's JSON (already parsed). Any problem makes the whole file invalid. */
export function parseResolutions(json: unknown): Resolutions {
  if (!isObject(json)) return { valid: false, problems: ['the file is not a JSON object'] };
  const problems: string[] = [];
  for (const k of Object.keys(json)) if (!FILE_KEYS.has(k)) problems.push(`unknown key "${k}"`);
  if (json.version !== 1) problems.push('version: must be 1');
  if (!Array.isArray(json.entries)) {
    problems.push('entries: not a list');
    return { valid: false, problems };
  }
  const entries: ResolutionEntry[] = [];
  json.entries.forEach((raw: unknown, i: number) => {
    const e = readEntry(raw, `entries[${i}]`, problems);
    if (e) entries.push(e);
  });
  findDuplicates(entries, problems);
  return problems.length > 0 ? { valid: false, problems } : { valid: true, entries };
}

/**
 * The resolution entry for a series ticker, or null when none matches or the file is invalid. An entry naming the series
 * exactly wins (a `series`, or a pattern without `*`); otherwise the matching `*` pattern with the longest prefix. Two
 * prefixes that both match one ticker are nested, so the longest is unambiguous.
 */
export function resolutionFor(file: Resolutions, seriesTicker: string): ResolutionEntry | null {
  if (!file.valid) return null;
  let best: ResolutionEntry | null = null;
  let bestLength = -1;
  for (const e of file.entries) {
    if (e.series === seriesTicker || e.pattern === seriesTicker) return e;
    const p = e.pattern;
    if (p === null || !p.endsWith('*')) continue;
    const prefix = p.slice(0, -1);
    if (seriesTicker.startsWith(prefix) && prefix.length > bestLength) {
      best = e;
      bestLength = prefix.length;
    }
  }
  return best;
}

/** Two read files as one, for the synthetic events: both must be valid, and no entry of one may collide with the other's. */
export function mergeResolutions(a: Resolutions, b: Resolutions): Resolutions {
  if (!a.valid || !b.valid) {
    return { valid: false, problems: [...(a.valid ? [] : a.problems.map((p) => `first file: ${p}`)), ...(b.valid ? [] : b.problems.map((p) => `second file: ${p}`))] };
  }
  const entries = [...a.entries, ...b.entries];
  const problems: string[] = [];
  findDuplicates(entries, problems, 'the two files');
  return problems.length > 0 ? { valid: false, problems } : { valid: true, entries };
}

/** The bundled resolutions: Kalshi's series, plus the fake's when `syntheticEvents` is set (the core sets it in a simulated run, `IMPROVEDBROCCOLI_SYNTHETIC=1`). */
export function bundledResolutions(opts: { syntheticEvents: boolean }): Resolutions {
  const real = parseResolutions(seriesResolutionsJson);
  return opts.syntheticEvents ? mergeResolutions(real, parseResolutions(syntheticResolutionsJson)) : real;
}
