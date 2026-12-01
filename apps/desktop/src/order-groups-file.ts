/**
 * The app's order groups, saved by main in a file of their own (decision 43, 64a; docs/stopping.md). The core makes the order groups and
 * reports each one; main saves its ID and its exchange index here before the core lets an order carry it, so main can trigger and reset
 * every group an order of improvedbroccoli's carries: at a press of the kill switch, and at every start (a press cut short by a quit never
 * leaves one triggered). A group lives on one exchange index, and Kalshi's trigger, reset and delete name it (Kenning's decision 39).
 * The kill switch's latch file used to hold them; that file goes, and its groups aren't carried over (docs/latch-removal.md).
 *
 * What the file holds (version 2, decision 44's 83a): `{"version":2,"groups":[{"id":"...","exchangeIndex":0}, ...],"marginGroup":"..."}`,
 * the groups oldest first, nothing else: at most `MAX_GROUPS` groups, each ID once and of the form a group ID has, each with a valid
 * exchange index (a safe integer from 0 to `MAX_EXCHANGE_INDEX`); and `marginGroup`, the app's margin order group for the perps entries
 * (decision 40: one group for both perps markets, which lives on no exchange index), of a group ID's form, or left out when none is held.
 * A version 1 file (`{"version":1,"groups":[...]}`, exactly those two keys) is read with no margin group; every write is version 2.
 * One file per environment, `order-groups-<environment>.json`, and a simulated run has its own (`order-groups-synthetic-<environment>.json`),
 * so a simulated run never changes what a real run reads.
 *
 * It does NOT fail closed, as the latch did: a read that can't be trusted gives no groups, and no groups held only weakens the backstop.
 * The kill switch's sweep still finds and cancels the app's orders by their keys; what is lost is main's trigger and reset of a group it
 * no longer holds.
 *
 * Reads (`load`, which never rejects):
 * - a missing file, with nothing in a leftover temporary file: no groups, the notice `missing`;
 * - a file (or a leftover) that can't be read after the tries: no groups, the notice `unreadable`, since what it holds is unknown;
 * - a file that isn't exactly the saved shape: its groups are lost (none), the notice `damaged`; the next change that writes replaces it;
 * - a temporary file a crash left behind (its write done, its rename not): its groups are added to the file's, the file's index kept for
 *   an ID in both, newest last and never past `MAX_GROUPS` (a leftover's extra groups past it are dropped, so no save can write a file
 *   that would read damaged). Its margin group is taken only when the file has none: the file's wins when both have one. A leftover that
 *   isn't the saved shape is a write cut off: it adds nothing, and the notice is `damaged`.
 *
 * Changes (`add`, `remove`, `setMarginGroup`) are each one read-modify-write, one at a time, in order. Each resolves true once saved and
 * false when not, and never rejects; on false the caller keeps the change in memory and tries again.
 * - A read that is `unreadable` is never written over: the change is refused (false), since the file may hold groups a write would lose.
 * - A `damaged` file is replaced by one holding only the change (and a leftover's groups).
 * - `add` is refused, touching no file, for an ID not of a group ID's form or an invalid exchange index; refused after the read for an
 *   ID held on another index (a group never changes index) or when `MAX_GROUPS` are held. An ID already held on the same index, and a
 *   `remove` of an ID not held, change nothing: true without a write, except when the read found a leftover temporary file, which is
 *   then folded into the file (written and renamed) first, so a group held only in a leftover is in the file before `add` answers true.
 * - `setMarginGroup` saves the margin group in its one slot, replacing the one held (undefined saves none); the groups are kept as they
 *   are. It is refused, touching no file, for an ID not of a group ID's form. The margin group already held changes nothing, as above.
 * - Writes go to the temporary file first (main's file operations flush it to disk before they resolve, `StateFileIo.writeFile`), then a
 *   rename over the file, so a crash leaves the old file or the new one whole. A busy file (EPERM, EBUSY, EACCES) is tried again, `TRIES`
 *   times in all with `retryMs` between; any other error ends the change (false). Nothing is removed after a failed change: a leftover
 *   can only add groups, and the next change that writes replaces it.
 * - Every file operation is cut off after `opTimeoutMs`. The cut-off operation may still finish later (a late rename could land over a
 *   later change), so while one hasn't settled, every change is refused (false) without touching a file; reads go on.
 *
 * The store writes no logs. Logs, where a caller writes them, are fixed phrases only, with no group ID in them.
 */
import type { Environment } from '@improvedbroccoli/protocol';
import { OP_TIMEOUT_MS, RETRY_MS, TRIES, type StateFileIo } from './state-file';

/** The most groups the file holds; more is not a file this build wrote. */
export const MAX_GROUPS = 1000;

/** The highest exchange index the file accepts (the lowest is 0). */
export const MAX_EXCHANGE_INDEX = 1000;

/** Whether `n` is a valid exchange index: a safe integer from 0 to `MAX_EXCHANGE_INDEX`. */
export const isExchangeIndex = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= MAX_EXCHANGE_INDEX;

/** A group ID's form, as the core's order client and main's reports check one. */
const GROUP_ID = /^[A-Za-z0-9_-]{1,200}$/;

/** Whether `v` has a group ID's form (the core's order client's, and main's reports'). */
export const isGroupId = (v: unknown): v is string => typeof v === 'string' && GROUP_ID.test(v);

/** What a read gives: the groups, oldest first, and each one's exchange index (exactly the listed IDs, each valid), and the margin group. */
export interface OrderGroupsRead {
  groups: string[];
  groupIndexes: Record<string, number>;
  /** The margin order group (decision 40, 83a), of a group ID's form; absent when the file holds none. */
  marginGroup?: string;
  /** Why the read isn't a plain saved file: `missing`, `unreadable` or `damaged` (see the header). */
  notice?: 'missing' | 'unreadable' | 'damaged';
}

export interface OrderGroupsStore {
  /** The saved groups and margin group. Never rejects. */
  load(): Promise<OrderGroupsRead>;
  /** Saves a group with its exchange index. True once saved (or already held on that index), false when not. Never rejects. */
  add(id: string, exchangeIndex: number): Promise<boolean>;
  /** Drops a group. True once saved (or not held), false when not. Never rejects. */
  remove(id: string): Promise<boolean>;
  /** Saves the margin group, replacing the one held (undefined: none). True once saved (or already held), false when not. Never rejects. */
  setMarginGroup(id: string | undefined): Promise<boolean>;
}

/** The order groups' file name for a run: the production file, and its own in a simulated run. */
export function orderGroupsFileName(environment: Environment, synthetic: boolean): string {
  return synthetic ? `order-groups-synthetic-${environment}.json` : `order-groups-${environment}.json`;
}

/** Each held group's exchange index, in the order the groups were added (a Map keeps it). */
type Held = Map<string, number>;

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Whether `value` has exactly these own keys. */
const hasExactly = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));

/** What a file holds: the groups with their indexes, and the margin group (undefined: none). */
interface Saved {
  held: Held;
  marginGroup?: string;
}

/** What a file holds, from its text, or undefined if it isn't exactly a saved shape, version 1 or 2 (see the header). */
function parseSaved(text: string): Saved | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(value)) return undefined;
  const { version, groups } = value;
  let marginGroup: string | undefined;
  if (version === 1) {
    // version 1 has no margin group
    if (!hasExactly(value, ['version', 'groups'])) return undefined;
  } else if (version === 2) {
    if (hasExactly(value, ['version', 'groups', 'marginGroup'])) {
      const m = value.marginGroup;
      if (!isGroupId(m)) return undefined;
      marginGroup = m;
    } else if (!hasExactly(value, ['version', 'groups'])) return undefined;
  } else return undefined;
  if (!Array.isArray(groups) || groups.length > MAX_GROUPS) return undefined;
  const held: Held = new Map();
  for (const entry of groups as unknown[]) {
    if (!isPlainObject(entry) || !hasExactly(entry, ['id', 'exchangeIndex'])) return undefined;
    const { id, exchangeIndex } = entry;
    if (!isGroupId(id) || !isExchangeIndex(exchangeIndex) || held.has(id)) return undefined;
    held.set(id, exchangeIndex);
  }
  return marginGroup === undefined ? { held } : { held, marginGroup };
}

/** The file's text for what it holds: always version 2, `marginGroup` left out when there is none. */
const textOf = (s: Saved): string =>
  JSON.stringify({
    version: 2,
    groups: [...s.held].map(([id, exchangeIndex]) => ({ id, exchangeIndex })),
    ...(s.marginGroup === undefined ? {} : { marginGroup: s.marginGroup }),
  });

/**
 * The file's groups with a leftover's added after them: the file's index wins for an ID in both, and never more than `MAX_GROUPS`.
 * The file's margin group wins when both have one; else the one there is.
 */
function union(file: Saved, leftover: Saved): Saved {
  const held: Held = new Map(file.held);
  for (const [id, exchangeIndex] of leftover.held) {
    if (held.size >= MAX_GROUPS) break;
    if (!held.has(id)) held.set(id, exchangeIndex);
  }
  const marginGroup = file.marginGroup ?? leftover.marginGroup;
  return marginGroup === undefined ? { held } : { held, marginGroup };
}

const toRead = (s: Saved, notice?: OrderGroupsRead['notice']): OrderGroupsRead => {
  const read: OrderGroupsRead = { groups: [...s.held.keys()], groupIndexes: Object.fromEntries(s.held) };
  if (s.marginGroup !== undefined) read.marginGroup = s.marginGroup;
  if (notice) read.notice = notice;
  return read;
};

/** Joins with a forward slash, as Windows takes it and as the tests' fake files are keyed. */
const join = (dir: string, name: string): string => `${dir.replace(/[\\/]+$/, '')}/${name}`;

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/** What one read of one file found. */
type Found = { kind: 'text'; text: string } | { kind: 'missing' } | { kind: 'error' };

/** What a read found: the groups and the margin group, the notice, and whether a leftover temporary file was there. */
interface Snapshot {
  saved: Saved;
  notice?: OrderGroupsRead['notice'];
  leftover: boolean;
}

export function createOrderGroupsStore(o: {
  /** The folder the file is in (Electron's user-data folder); it must already exist. */
  dir: string;
  io: StateFileIo;
  environment: Environment;
  /** Whether this is a simulated run, which keeps its own file. */
  synthetic: boolean;
  /** The longest one file operation may take, in milliseconds (default `OP_TIMEOUT_MS`). */
  opTimeoutMs?: number;
  /** The pause between tries, in milliseconds (default `RETRY_MS`). */
  retryMs?: number;
}): OrderGroupsStore {
  const raw = o.io;
  const opTimeoutMs = o.opTimeoutMs ?? OP_TIMEOUT_MS;
  const retryMs = o.retryMs ?? RETRY_MS;
  const file = join(o.dir, orderGroupsFileName(o.environment, o.synthetic));
  const tmp = `${file}.tmp`;

  // How many operations timed out and haven't settled yet: while it is above zero, every change is refused (see the header).
  let stuck = 0;

  /** One file operation, given up on after `opTimeoutMs` with the code ETIMEDOUT (which nothing tries again). */
  function timed<T>(op: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let over = false;
      let timedOut = false;
      const handle = setTimeout(() => {
        if (over) return;
        over = true;
        timedOut = true;
        stuck++;
        reject(Object.assign(new Error('the file operation timed out'), { code: 'ETIMEDOUT' }));
      }, opTimeoutMs);
      const settle = (done: () => void): void => {
        if (timedOut) stuck--;
        if (over) return;
        over = true;
        clearTimeout(handle);
        done();
      };
      let started: Promise<T>;
      try {
        started = op();
      } catch (err) {
        settle(() => reject(err));
        return;
      }
      started.then(
        (value) => settle(() => resolve(value)),
        (err) => settle(() => reject(err)),
      );
    });
  }

  // Reads and changes run one at a time, in order.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };

  /** One file, read up to `TRIES` times while it fails with anything but "missing" (a transient error may pass). A read that timed out is not tried again. */
  async function find(path: string): Promise<Found> {
    for (let attempt = 1; ; attempt++) {
      try {
        const text = await timed(() => raw.readFile(path));
        if (typeof text === 'string') return { kind: 'text', text };
      } catch (err) {
        if (codeOf(err) === 'ENOENT') return { kind: 'missing' };
        if (codeOf(err) === 'ETIMEDOUT') return { kind: 'error' };
      }
      if (attempt >= TRIES) return { kind: 'error' };
      await realSleep(retryMs);
    }
  }

  /** The file, then the temporary file a crash may have left (see the header). */
  async function read(): Promise<Snapshot> {
    const unreadable: Snapshot = { saved: { held: new Map() }, notice: 'unreadable', leftover: false };
    const main = await find(file);
    if (main.kind === 'error') return unreadable;
    let saved: Saved = { held: new Map() };
    let notice: OrderGroupsRead['notice'];
    if (main.kind === 'text') {
      const parsed = parseSaved(main.text);
      if (parsed) saved = parsed;
      else notice = 'damaged';
    }
    const left = await find(tmp);
    if (left.kind === 'error') return unreadable;
    if (left.kind === 'text') {
      const parsed = parseSaved(left.text);
      if (parsed) saved = union(saved, parsed);
      else notice = 'damaged';
    }
    if (notice === undefined && main.kind === 'missing' && saved.held.size === 0 && saved.marginGroup === undefined) notice = 'missing';
    return { saved, notice, leftover: left.kind === 'text' };
  }

  /** An operation tried again while the system says the file is busy or refused (EPERM, EBUSY, EACCES), up to `TRIES` times; any other error ends it at once. */
  async function retrying(op: () => Promise<void>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await timed(op);
        return;
      } catch (err) {
        const code = codeOf(err);
        if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt >= TRIES) throw err;
      }
      await realSleep(retryMs);
    }
  }

  /** The temporary file, then the rename over the file. True once both are done. */
  async function write(saved: Saved): Promise<boolean> {
    const text = textOf(saved);
    try {
      await retrying(() => raw.writeFile(tmp, text));
      await retrying(() => raw.rename(tmp, file));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * One read-modify-write (run inside the queue). `edit` gives what to save, `same` when nothing changes, or `refused`. Refused
   * without touching a file while an operation that timed out is still pending, and without writing when the read is unreadable.
   */
  async function change(valid: boolean, edit: (current: Saved) => Saved | 'same' | 'refused'): Promise<boolean> {
    if (!valid || stuck > 0) return false;
    const current = await read();
    if (current.notice === 'unreadable') return false;
    const next = edit(current.saved);
    if (next === 'refused') return false;
    // nothing changes: no write, unless a leftover is there to fold into the file (see the header)
    if (next === 'same') return current.leftover ? write(current.saved) : true;
    return write(next);
  }

  /** `held` with the margin group `s` holds, kept as it is. */
  const withHeld = (s: Saved, held: Held): Saved => (s.marginGroup === undefined ? { held } : { held, marginGroup: s.marginGroup });

  return {
    load: async () => {
      try {
        const { saved, notice } = await serial(read);
        return toRead(saved, notice);
      } catch {
        return toRead({ held: new Map() }, 'unreadable');
      }
    },
    add: (id, exchangeIndex) =>
      serial(() =>
        change(isGroupId(id) && isExchangeIndex(exchangeIndex), (s) => {
          const { held } = s;
          // a group never changes index: the same one is already saved, another is refused
          if (held.has(id)) return held.get(id) === exchangeIndex ? 'same' : 'refused';
          if (held.size >= MAX_GROUPS) return 'refused';
          return withHeld(s, new Map(held).set(id, exchangeIndex));
        }),
      ).catch(() => false),
    remove: (id) =>
      serial(() =>
        change(true, (s) => {
          if (!s.held.has(id)) return 'same';
          const next = new Map(s.held);
          next.delete(id);
          return withHeld(s, next);
        }),
      ).catch(() => false),
    setMarginGroup: (id) =>
      serial(() =>
        change(id === undefined || isGroupId(id), (s) => {
          if (s.marginGroup === id) return 'same';
          return id === undefined ? { held: s.held } : { held: s.held, marginGroup: id };
        }),
      ).catch(() => false),
  };
}
