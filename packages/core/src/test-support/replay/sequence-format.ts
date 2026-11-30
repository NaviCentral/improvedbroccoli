/**
 * The replay tests' sequence format (test support, not shipped): a JSONL file of lines in the raw recorder's line shape (docs/raw-feed.md)
 * plus test-only kinds (`act`, `expect`, `note`, and `s`, the stream a line belongs to). Synthetic data only. Phase 2 replays real
 * recordings with the same player.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

export type Stream = 'public' | 'private';
export type Line =
  | { t: number; k: 'start' | 'stop'; [x: string]: unknown } // ignored
  | { t: number; k: 'open'; s: Stream; c: number } // the feed's socket opens
  | { t: number; k: 'close'; s: Stream; c: number; code?: number } // Kalshi closes it
  | { t: number; k: 'ping'; s: Stream; c: number }
  | { t: number; k: 'in'; s: Stream; c: number; m: string } // a frame Kalshi sends (`m` may hold `{{sid:<channel>}}`)
  | { t: number; k: 'out'; s: Stream; c: number; m: string; optional?: boolean } // a command the feed must send next (compared as JSON, `id` ignored)
  | { t: number; k: 'gap'; [x: string]: unknown } // ignored
  | {
      t: number;
      k: 'rest';
      method: 'GET' | 'POST' | 'PUT' | 'DELETE';
      path: string;
      req?: string;
      status: number;
      ms: number;
      m?: string;
      err?: 'network' | 'aborted';
      exact?: boolean;
      optional?: boolean;
      repeat?: boolean;
    }
  | { t: number; k: 'act'; do: 'place' | 'cancel' | 'move' | 'close' | 'put-back' | 'subscribe' | 'account' | 'latch'; as?: string; intent?: Record<string, unknown>; orderKey?: string; ticker?: string }
  | {
      t: number;
      k: 'expect';
      what: 'result' | 'order' | 'fill' | 'requested' | 'not-requested' | 'not-named' | 'said';
      of?: string;
      match?: Record<string, unknown>;
      key?: string;
      tradeId?: string;
      source?: 'feed' | 'rest';
      state?: string;
      method?: string;
      path?: string;
      count?: number;
      text?: string;
    }
  | { t?: number; k: 'note'; text: string };

/** What a field must be: `number` (finite), `int` (a whole number), `string`, `boolean`, `object` (a plain object, not an array), or one of a list of strings. */
type FieldType = 'number' | 'int' | 'string' | 'boolean' | 'object' | readonly string[];
interface Field {
  type: FieldType;
  optional?: boolean;
}

const STREAMS = ['public', 'private'] as const;
const T: Field = { type: 'number' };
const S: Field = { type: STREAMS };
const C: Field = { type: 'int' };

/**
 * The kinds whose fields are all known: a field not in their spec is an error (a misspelt `optinal` must not pass as nothing). `start`, `stop`,
 * `gap` and `open` are left out: a recording's own lines of those kinds carry extra fields.
 */
const STRICT = new Set(['act', 'expect', 'rest', 'in', 'out', 'ping', 'close', 'note']);

/** The fields each kind of line has (beyond `k`); for a kind not in STRICT a field not listed is not checked (a recording's extra fields pass). */
const SPEC: Record<string, Record<string, Field>> = {
  start: { t: T },
  stop: { t: T },
  gap: { t: T },
  open: { t: T, s: S, c: C },
  close: { t: T, s: S, c: C, code: { type: 'int', optional: true } },
  ping: { t: T, s: S, c: C },
  in: { t: T, s: S, c: C, m: { type: 'string' } },
  out: { t: T, s: S, c: C, m: { type: 'string' }, optional: { type: 'boolean', optional: true } },
  rest: {
    t: T,
    method: { type: ['GET', 'POST', 'PUT', 'DELETE'] },
    path: { type: 'string' },
    req: { type: 'string', optional: true },
    status: { type: 'int' },
    ms: { type: 'number' },
    m: { type: 'string', optional: true },
    err: { type: ['network', 'aborted'], optional: true },
    exact: { type: 'boolean', optional: true },
    optional: { type: 'boolean', optional: true },
    repeat: { type: 'boolean', optional: true },
  },
  act: {
    t: T,
    do: { type: ['place', 'cancel', 'move', 'close', 'put-back', 'subscribe', 'account', 'latch'] },
    as: { type: 'string', optional: true },
    intent: { type: 'object', optional: true },
    orderKey: { type: 'string', optional: true },
    ticker: { type: 'string', optional: true },
  },
  expect: {
    t: T,
    what: { type: ['result', 'order', 'fill', 'requested', 'not-requested', 'not-named', 'said'] },
    of: { type: 'string', optional: true },
    match: { type: 'object', optional: true },
    key: { type: 'string', optional: true },
    tradeId: { type: 'string', optional: true },
    source: { type: ['feed', 'rest'], optional: true },
    state: { type: 'string', optional: true },
    method: { type: 'string', optional: true },
    path: { type: 'string', optional: true },
    count: { type: 'int', optional: true },
    text: { type: 'string', optional: true },
  },
  note: { t: { type: 'number', optional: true }, text: { type: 'string' } },
};

function typeError(value: unknown, type: FieldType): string | undefined {
  if (Array.isArray(type)) {
    return typeof value === 'string' && type.includes(value) ? undefined : `one of ${type.join(', ')}`;
  }
  switch (type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? undefined : 'a number';
    case 'int':
      return typeof value === 'number' && Number.isInteger(value) ? undefined : 'a whole number';
    case 'string':
      return typeof value === 'string' ? undefined : 'a string';
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'true or false';
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value) ? undefined : 'an object';
  }
  return undefined;
}

/** Parses a JSONL file: blank lines skipped; an unknown `k`, a field of the wrong type or (on the kinds in STRICT) an unknown field throws naming the line number. */
export function loadSequence(file: string): Line[] {
  const name = path.basename(file);
  const out: Line[] = [];
  const rows = readFileSync(file, 'utf8').split(/\r?\n/);
  rows.forEach((row, i) => {
    if (row.trim() === '') return;
    const where = `${name} line ${i + 1}`;
    let value: unknown;
    try {
      value = JSON.parse(row);
    } catch {
      throw new Error(`${where}: not valid JSON`);
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${where}: not an object`);
    const line = value as Record<string, unknown>;
    const k = line.k;
    if (typeof k !== 'string') throw new Error(`${where}: no kind (k)`);
    const spec = Object.hasOwn(SPEC, k) ? SPEC[k] : undefined;
    if (!spec) throw new Error(`${where}: unknown kind "${k}"`);
    if (STRICT.has(k)) {
      for (const field of Object.keys(line)) {
        if (field !== 'k' && !Object.hasOwn(spec, field)) throw new Error(`${where}: unknown field "${field}" on "${k}" lines`);
      }
    }
    for (const [field, f] of Object.entries(spec)) {
      const v = line[field];
      if (v === undefined) {
        if (!f.optional) throw new Error(`${where}: "${field}" is missing (${k} needs ${typeError(undefined, f.type)})`);
        continue;
      }
      const bad = typeError(v, f.type);
      if (bad) throw new Error(`${where}: "${field}" must be ${bad}`);
    }
    out.push(line as unknown as Line);
  });
  return out;
}
