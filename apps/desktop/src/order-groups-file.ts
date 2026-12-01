/**
 * The app's order groups, saved by main in a file of their own (decision 43, 64a; docs/stopping.md). The core makes the order groups and
 * reports each one; main saves its ID and its exchange index here before the core lets an order carry it, so main can trigger and reset
 * every group an order of improvedbroccoli's carries: at a press of the kill switch, and at every start (a press cut short by a quit never
 * leaves one triggered). A group lives on one exchange index, and Kalshi's trigger, reset and delete name it (Kenning's decision 39).
 * The kill switch's latch file used to hold them; that file goes, and its groups aren't carried over (docs/latch-removal.md).
 *
 * What the file holds: `{"version":1,"groups":[{"id":"...","exchangeIndex":0}, ...]}`, oldest first, nothing else: at most `MAX_GROUPS`
 * groups, each ID once and of the form a group ID has, each with a valid exchange index (a safe integer from 0 to `MAX_EXCHANGE_INDEX`).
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
 *   that would read damaged). A leftover that isn't the saved shape is a write cut off: it adds nothing, and the notice is `damaged`.
 *
 * Changes (`add`, `remove`) are each one read-modify-write, one at a time, in order. Each resolves true once saved and false when not,
 * and never rejects; on false the caller keeps the group in memory and tries again.
 * - A read that is `unreadable` is never written over: the change is refused (false), since the file may hold groups a write would lose.
 * - A `damaged` file is replaced by one holding only the change (and a leftover's groups).
 * - `add` is refused, touching no file, for an ID not of a group ID's form or an invalid exchange index; refused after the read for an
 *   ID held on another index (a group never changes index) or when `MAX_GROUPS` are held. An ID already held on the same index, and a
 *   `remove` of an ID not held, change nothing: true without a write, except when the read found a leftover temporary file, which is
 *   then folded into the file (written and renamed) first, so a group held only in a leftover is in the file before `add` answers true.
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

const isGroupId = (v: unknown): v is string => typeof v === 'string' && GROUP_ID.test(v);

/** What a read gives: the groups, oldest first, and each one's exchange index (exactly the listed IDs, each valid). */
export interface OrderGroupsRead {
  groups: string[];
  groupIndexes: Record<string, number>;
  /** Why the read isn't a plain saved file: `missing`, `unreadable` or `damaged` (see the header). */
  notice?: 'missing' | 'unreadable' | 'damaged';
}

export interface OrderGroupsStore {
  /** The saved groups. Never rejects. */
  load(): Promise<OrderGroupsRead>;
  /** Saves a group with its exchange index. True once saved (or already held on that index), false when not. Never rejects. */
  add(id: string, exchangeIndex: number): Promise<boolean>;
  /** Drops a group. True once saved (or not held), false when not. Never rejects. */
  remove(id: string): Promise<boolean>;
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

/** The groups in a file's text, or undefined if it isn't exactly the saved shape (see the header). */
function parseGroups(text: string): Held | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(value) || !hasExactly(value, ['version', 'groups'])) return undefined;
  const { version, groups } = value;
  if (version !== 1 || !Array.isArray(groups) || groups.length > MAX_GROUPS) return undefined;
  const held: Held = new Map();
  for (const entry of groups as unknown[]) {
    if (!isPlainObject(entry) || !hasExactly(entry, ['id', 'exchangeIndex'])) return undefined;
    const { id, exchangeIndex } = entry;
    if (!isGroupId(id) || !isExchangeIndex(exchangeIndex) || held.has(id)) return undefined;
    held.set(id, exchangeIndex);
  }
  return held;
}

/** The file's text for `held`. */
const textOf = (held: Held): string => JSON.stringify({ version: 1, groups: [...held].map(([id, exchangeIndex]) => ({ id, exchangeIndex })) });

/** The file's groups with a leftover's added after them: the file's index wins for an ID in both, and never more than `MAX_GROUPS`. */
function union(file: Held, leftover: Held): Held {
  const out: Held = new Map(file);
  for (const [id, exchangeIndex] of leftover) {
    if (out.size >= MAX_GROUPS) break;
    if (!out.has(id)) out.set(id, exchangeIndex);
  }
  return out;
}

const toRead = (held: Held, notice?: OrderGroupsRead['notice']): OrderGroupsRead => {
  const read: OrderGroupsRead = { groups: [...held.keys()], groupIndexes: Object.fromEntries(held) };
  if (notice) read.notice = notice;
  return read;
};

/** Joins with a forward slash, as Windows takes it and as the tests' fake files are keyed. */
const join = (dir: string, name: string): string => `${dir.replace(/[\\/]+$/, '')}/${name}`;

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/** What one read of one file found. */
type Found = { kind: 'text'; text: string } | { kind: 'missing' } | { kind: 'error' };

/** What a read found: the groups, the notice, and whether a leftover temporary file was there. */
interface Snapshot {
  held: Held;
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
    const unreadable: Snapshot = { held: new Map(), notice: 'unreadable', leftover: false };
    const main = await find(file);
    if (main.kind === 'error') return unreadable;
    let held: Held = new Map();
    let notice: OrderGroupsRead['notice'];
    if (main.kind === 'text') {
      const parsed = parseGroups(main.text);
      if (parsed) held = parsed;
      else notice = 'damaged';
    }
    const left = await find(tmp);
    if (left.kind === 'error') return unreadable;
    if (left.kind === 'text') {
      const parsed = parseGroups(left.text);
      if (parsed) held = union(held, parsed);
      else notice = 'damaged';
    }
    if (notice === undefined && main.kind === 'missing' && held.size === 0) notice = 'missing';
    return { held, notice, leftover: left.kind === 'text' };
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
  async function write(held: Held): Promise<boolean> {
    const text = textOf(held);
    try {
      await retrying(() => raw.writeFile(tmp, text));
      await retrying(() => raw.rename(tmp, file));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * One read-modify-write (run inside the queue). `edit` gives the groups to save, `same` when nothing changes, or `refused`. Refused
   * without touching a file while an operation that timed out is still pending, and without writing when the read is unreadable.
   */
  async function change(valid: boolean, edit: (held: Held) => Held | 'same' | 'refused'): Promise<boolean> {
    if (!valid || stuck > 0) return false;
    const current = await read();
    if (current.notice === 'unreadable') return false;
    const next = edit(current.held);
    if (next === 'refused') return false;
    // nothing changes: no write, unless a leftover is there to fold into the file (see the header)
    if (next === 'same') return current.leftover ? write(current.held) : true;
    return write(next);
  }

  return {
    load: async () => {
      try {
        const { held, notice } = await serial(read);
        return toRead(held, notice);
      } catch {
        return toRead(new Map(), 'unreadable');
      }
    },
    add: (id, exchangeIndex) =>
      serial(() =>
        change(isGroupId(id) && isExchangeIndex(exchangeIndex), (held) => {
          // a group never changes index: the same one is already saved, another is refused
          if (held.has(id)) return held.get(id) === exchangeIndex ? 'same' : 'refused';
          if (held.size >= MAX_GROUPS) return 'refused';
          return new Map(held).set(id, exchangeIndex);
        }),
      ).catch(() => false),
    remove: (id) =>
      serial(() =>
        change(true, (held) => {
          if (!held.has(id)) return 'same';
          const next = new Map(held);
          next.delete(id);
          return next;
        }),
      ).catch(() => false),
  };
}
