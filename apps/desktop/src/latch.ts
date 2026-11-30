/**
 * The kill switch's latch, saved by main (docs/stopping.md, "The kill switch and the latch"; KaDesk's decisions 8 point 1, 12 point 6, 15 point 1
 * and 21). Main keeps it in its own file so it holds while the core is hung, restarting or dead, and across restarts of the app.
 *
 * What the file holds: whether the latch is set, the "trigger pending" flag (main has latched but Kalshi hasn't yet confirmed the order
 * groups' triggers), the IDs of the live order groups the core reported, and each group's exchange index (Kenning's decisions 6 and 39: a group
 * lives on one exchange index, and Kalshi's trigger, reset and delete name it). The kill switch itself (step 2) uses this store; the
 * store only keeps the file.
 *
 * The file is version 2 (`groupIndexes`: one valid index for each listed ID, no other keys). Version 1, which the build before Kenning's decision 39
 * wrote, has no indexes and reads as every group on index 0 (that build made only index-0 groups). Anything else reads damaged, so a
 * version-2 file read by an older build reads damaged, which is latched: the safe side. A group ID never changes index: wherever two
 * sources hold the same ID (the file and a leftover, markers, `known`), the first source's index is kept. An exchange index is valid
 * when it is a safe integer from 0 to 1000.
 *
 * One file per environment (and a simulated run has its own), because the groups and the trigger belong to one environment's orders and
 * its trading key; the file stays `latch-production.json`, the name the cut-over's imported data carries (Kenning's decision 8). This is the build's reading: docs/stopping.md says "its own file"
 * and doesn't say whether it is one file or one per environment.
 *
 * It fails closed (the owner's decision, recorded in KaDesk's decision 21: a missing file means latched). A file that is missing, can't be read,
 * or isn't a saved latch reads as LATCHED: nothing may be sent until the owner re-arms after review. A fresh install therefore starts
 * latched, and so does an app whose latch file was deleted.
 *
 * Who may write what. Every change is one read-modify-write, one at a time. Only `rearm()` ever writes "not latched"; `latch()`,
 * `setTriggerPending(true)`, the group calls and the rest keep a set latch set. So no caller can clear the latch by mistake.
 *
 * A file that can't be read for now (a busy or locked file: the notice `unreadable`) is never written over by a change, because writing
 * would throw away the latch and the order groups it holds; the change is refused instead. The one exception is how `latch()` still holds
 * on such a file: see it below (it writes a latched marker file beside the file and leaves the file alone). A file that is damaged
 * is replaced by a latched one with no groups, which loses nothing worth keeping since it read latched anyway.
 *
 * Writes go to a temporary file first, then a rename over the old one, as trading-lock.ts does (docs/desktop.md, "Starting"), so a
 * crash of the app leaves the old file or the new. The write and the rename are tried again when Windows says the file is busy (an
 * antivirus scan or the indexer can hold it for a moment). Main's file operations flush the temporary file's content to disk before the
 * rename (`LatchFileIo.writeFile`), so a crash of the app or of Windows leaves the old file or the new one whole, and a partial file
 * reads as LATCHED, the safe side. What is not guaranteed: a power cut right after the rename may still bring back the OLD file (the
 * rename itself is not flushed). That is unverified; NTFS journals its metadata, so the window is thought to be short. A temporary file
 * left behind by a crash is read with the file, and the stricter of the two wins.
 *
 * The marker. When the normal change can't be made, `latch()` and `latchSync()` write a marker, a latched state that holds what the
 * caller knew (its pending flag and groups). There are two marker names, `<file>.latched` and `<file>.latched2`, tried in that order. The
 * marker has its own names so it never overwrites a leftover temporary file, which may hold the only copy of the pending flag or the
 * groups, and a failed re-arm never overwrites it. Writing one: a name that doesn't exist (ENOENT) takes it; a name that exists and
 * parses is written over with the UNION of its content and the new one (latched, the pending flag ORed, the groups unioned), so nothing
 * an earlier marker held is lost if the write completes; a name that exists but can't be read or doesn't parse is left alone and the
 * next name is tried. A crash in the middle of a write of the superset leaves a damaged marker, which still reads latched (only what
 * the old marker held is then lost). If neither name can take it, the main file is removed (`latch()`) or unlinked (`latchSync()`).
 * A read takes the stricter of the file, the leftover and both markers, and a marker always reads latched. The next change that is
 * saved removes the markers its own read saw (its state already includes theirs); if a removal fails, a latched change goes on (the
 * marker only tightens), and a re-arm is rejected, so the state still reads latched. A change removes only a marker its own read saw,
 * so a marker written by `latchSync()` while a change was in flight stays.
 *
 * `latch(known)` keeps what main knows on the normal path too: the file is written latched, with the pending flag ORed with
 * `known`'s and the groups (with their indexes) unioned with `known`'s, so a missing or damaged read doesn't lose main's memory. It answers which route
 * saved the latch: 'file', 'marker' or 'removed' (then the flag and the groups are NOT saved).
 *
 * Every file operation is cut off after `opTimeoutMs` (a hung scanner or drive must not jam the serial queue). The cut-off operation
 * may still finish later, and that is not harmless by itself: a late write can land in the temporary file (a read takes it as a
 * leftover), but a late RENAME can still move the temporary file over the main file, and a late write can sit between a later change's
 * write and its rename. So the store counts the operations that timed out and haven't settled yet. While the count is above zero every
 * change through `apply` (the re-arm included) is refused without touching a file ('a file operation is still pending'), and `latch()`
 * goes straight to the marker. The count drops when the operation settles, either way; reads (`load`) and `latchSync()` go on.
 * Logs, where a caller writes them, are fixed phrases only.
 */
import type { Environment } from '@improvedbroccoli/protocol';

/** The file operations this needs; main passes node:fs/promises, tests a fake. */
export interface LatchFileIo {
  readFile(path: string): Promise<string>;
  /** Main's version flushes the content to disk before it resolves. */
  writeFile(path: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Removes a file: the stale temporary file after a failed change, the markers once a change is saved, and the fall back to "missing" (which reads latched) when the latch can't be saved otherwise. */
  unlink(path: string): Promise<void>;
  /** For the last attempt at quit only (`latchSync`). Reads as UTF-8; throws with the error's code (ENOENT for a missing file). */
  readFileSync(path: string): string;
  writeFileSync(path: string, text: string): void;
  unlinkSync(path: string): void;
}

/** What main keeps about the latch. */
export interface LatchState {
  /** The latch is set: no new order goes, closes included, until the owner re-arms after review. */
  latched: boolean;
  /** Main has latched but Kalshi hasn't confirmed every order group's trigger yet; it stays set across restarts until it has. Never set without `latched`. */
  triggerPending: boolean;
  /** The IDs of the live order groups (main triggers each of them itself). No duplicates. */
  groups: string[];
  /** Each group's exchange index: exactly the IDs in `groups`, each with a valid index (Kenning's decision 39). */
  groupIndexes: Record<string, number>;
}

/**
 * Why a read isn't a plain saved latch: `missing` (no file: a fresh install, or a deleted file), `unreadable` (a read error other than a
 * missing file, even after trying again) or `damaged` (it isn't a saved latch, or a leftover temporary file isn't). The state is then latched.
 */
export type LatchNotice = 'missing' | 'unreadable' | 'damaged';

/** What a read gives. */
export interface LatchRead extends LatchState {
  notice?: LatchNotice;
}

/** The most live groups the file holds; more is not a latch file this build wrote. */
export const MAX_GROUPS = 1000;
const MAX_GROUP_ID_LENGTH = 200;

/** How long one file operation may take before it is given up on (milliseconds). */
export const OP_TIMEOUT_MS = 5000;

/** How often a read that failed, or a write, rename or removal the system refused as busy, is tried (in all), and the pause between tries. */
export const TRIES = 5;
export const RETRY_MS = 50;

/** The state a file that can't be trusted reads as: latched, with nothing else known. */
const closedState = (): LatchState => ({ latched: true, triggerPending: false, groups: [], groupIndexes: {} });

/** What the caller of `latch()` or `latchSync()` knows (main's memory): the pending flag and the live groups. Written into the marker. */
export interface LatchKnown {
  triggerPending: boolean;
  groups: string[];
  groupIndexes: Record<string, number>;
}

/** The highest exchange index the file accepts (the lowest is 0). */
export const MAX_EXCHANGE_INDEX = 1000;

/** Whether `n` is a valid exchange index: a safe integer from 0 to `MAX_EXCHANGE_INDEX`. */
export const isExchangeIndex = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= MAX_EXCHANGE_INDEX;

/** The union of two lists of group IDs, each ID once. */
const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])];

/** What holds groups: their IDs and, for each, its index. */
type Held = Pick<LatchState, 'groups' | 'groupIndexes'>;

/** The union of two sources' groups: the IDs unioned, each ID with the index of the first source that has it (so an ID never changes index). */
function mergeHeld(first: Held, second: Held): Held {
  const groups = union(first.groups, second.groups);
  const groupIndexes = Object.fromEntries(groups.map((id) => [id, Object.hasOwn(first.groupIndexes, id) ? first.groupIndexes[id]! : second.groupIndexes[id]!]));
  return { groups, groupIndexes };
}

/**
 * What the caller of `latch()` or `latchSync()` knew, cleaned: the pending flag if it is a boolean (else false), and the group IDs that
 * are valid (non-empty strings, not too long, each once, each with a valid exchange index in `groupIndexes`), dropped one by one, so one
 * bad ID or index doesn't cost the flag or the other groups. Anything that isn't an object counts as nothing known.
 */
function cleanKnown(known?: LatchKnown): LatchKnown {
  const out: LatchKnown = { triggerPending: false, groups: [], groupIndexes: {} };
  if (typeof known !== 'object' || known === null) return out;
  if (typeof known.triggerPending === 'boolean') out.triggerPending = known.triggerPending;
  if (Array.isArray(known.groups)) {
    const given: Record<string, unknown> = typeof known.groupIndexes === 'object' && known.groupIndexes !== null && !Array.isArray(known.groupIndexes) ? known.groupIndexes : {};
    const kept = new Map<string, number>();
    for (const id of known.groups as unknown[]) {
      if (typeof id !== 'string' || id.length === 0 || id.length > MAX_GROUP_ID_LENGTH || kept.has(id)) continue;
      const index = Object.hasOwn(given, id) ? given[id] : undefined;
      if (!isExchangeIndex(index)) continue;
      if (kept.size >= MAX_GROUPS) break;
      kept.set(id, index);
    }
    out.groups = [...kept.keys()];
    out.groupIndexes = Object.fromEntries(kept);
  }
  return out;
}

/**
 * What a marker name will hold: always latched, with what the caller knew, and, when the name already holds a marker that parses, the
 * union with it (the pending flag ORed, the groups unioned).
 */
function markerState(known: LatchKnown, held?: LatchState): LatchState {
  if (!held) return { latched: true, triggerPending: known.triggerPending, groups: known.groups, groupIndexes: known.groupIndexes };
  return { latched: true, triggerPending: held.triggerPending || known.triggerPending, ...mergeHeld(held, known) };
}

/** The marker's text. */
function markerText(state: LatchState): string {
  return `${JSON.stringify({ version: 2, latched: true, triggerPending: state.triggerPending, groups: state.groups, groupIndexes: state.groupIndexes })}\n`;
}

function validGroups(groups: unknown): groups is string[] {
  if (!Array.isArray(groups) || groups.length > MAX_GROUPS) return false;
  const seen = new Set<string>();
  for (const id of groups) {
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_GROUP_ID_LENGTH || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

/** Whether `indexes` is a plain object with exactly one valid exchange index for each ID in `groups` (distinct, checked by the caller) and no other keys. */
function validGroupIndexes(groups: unknown, indexes: unknown): boolean {
  if (!Array.isArray(groups) || typeof indexes !== 'object' || indexes === null || Array.isArray(indexes)) return false;
  if (Object.keys(indexes).length !== groups.length) return false;
  return groups.every((id) => typeof id === 'string' && Object.hasOwn(indexes, id) && isExchangeIndex((indexes as Record<string, unknown>)[id]));
}

/**
 * Whether `value` is a state main may save: both flags booleans, a list of distinct non-empty group IDs with exactly one valid exchange
 * index each, and no pending trigger without the latch (a pending trigger means main has latched, so the other combination is a file this
 * build didn't write).
 */
export function isLatchState(value: unknown): value is LatchState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { latched, triggerPending, groups } = value as Record<string, unknown>;
  if (!validGroupIndexes(groups, (value as Record<string, unknown>).groupIndexes)) return false;
  return typeof latched === 'boolean' && typeof triggerPending === 'boolean' && (latched || !triggerPending) && validGroups(groups);
}

/**
 * The state in the file's text, or undefined if it isn't a saved latch (wrong version, wrong shape, extra fields, or not JSON). Version 1
 * has no `groupIndexes` (a version-1 file that has one is damaged) and gives every ID index 0; version 2 must carry a well-formed map.
 */
export function parseLatch(text: string): LatchState | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { version, latched, triggerPending, groups, groupIndexes, ...rest } = value as Record<string, unknown>;
  if ((version !== 1 && version !== 2) || Object.keys(rest).length > 0) return undefined;
  if (version === 1 && Object.hasOwn(value, 'groupIndexes')) return undefined;
  const indexes = version === 1 ? (Array.isArray(groups) ? Object.fromEntries(groups.map((id) => [id, 0])) : undefined) : groupIndexes;
  const state = { latched, triggerPending, groups, groupIndexes: indexes };
  return isLatchState(state)
    ? { latched: state.latched, triggerPending: state.triggerPending, groups: [...state.groups], groupIndexes: Object.fromEntries(Object.entries(state.groupIndexes)) }
    : undefined;
}

/** The latch's file name for a run: the production file, and its own in a simulated run. */
export function latchFileName(environment: Environment, synthetic: boolean): string {
  return synthetic ? `latch-synthetic-${environment}.json` : `latch-${environment}.json`;
}

export interface LatchStoreOptions {
  /** The folder the file is in (Electron's user-data folder); it must already exist. */
  dir: string;
  fs: LatchFileIo;
  /** The run's environment: exactly production, no default (a store built with anything else is refused). */
  environment: Environment;
  /** Whether this is a simulated run, which keeps its own file so it never changes what a real run reads. Required: a missing answer must not pick the real file. */
  synthetic: boolean;
  /** Waits this many milliseconds between tries; tests pass one that doesn't wait. */
  sleep?: (ms: number) => Promise<void>;
  /** The longest one file operation may take, in milliseconds (default `OP_TIMEOUT_MS`). */
  opTimeoutMs?: number;
  /** Starts a timer that calls `onTimeout` after `ms` and returns the function that stops it; tests pass one they fire by hand. */
  startTimer?: (ms: number, onTimeout: () => void) => () => void;
}

export interface LatchStore {
  /** The saved state; never rejects. A file that is missing, can't be used or is damaged reads latched, with a `notice`. */
  load(): Promise<LatchRead>;
  /**
   * Sets the latch, keeping the groups and the pending flag, and adding `known`'s flag (ORed) and groups (unioned). Never clears it. If the
   * normal change fails for any reason (a file that can't be read included), or an operation that timed out is still pending, it writes
   * a marker (`<file>.latched`, else `<file>.latched2`, with `known`'s flag and groups, unioned with a marker already there) instead and
   * leaves the main file alone; if that fails too, it removes the main file (a missing file reads latched). Resolves with the route that
   * saved the latch: 'file' (the normal change), 'marker', or 'removed' (the flag and the groups are then not saved). Rejects only if all
   * three failed. Invalid parts of `known` count as nothing known, one by one.
   */
  latch(known?: LatchKnown): Promise<'file' | 'marker' | 'removed'>;
  /** The owner's re-arm: the only call that writes "not latched"; keeps the groups. Rejects while a trigger is pending (the message 'a trigger is still pending'), or if it couldn't save. */
  rearm(): Promise<void>;
  /** Sets or clears the trigger-pending flag, keeping the rest. Setting it also sets the latch. Rejects for anything but a boolean. */
  setTriggerPending(on: boolean): Promise<void>;
  /** Adds a live order group's ID with its exchange index (nothing changes if the ID is there: it keeps its index). Rejects for an invalid index. */
  addGroup(id: string, exchangeIndex: number): Promise<void>;
  /** Removes an order group's ID and its index (nothing changes if it isn't there). */
  removeGroup(id: string): Promise<void>;
  /**
   * A synchronous last attempt at quit: a marker (with `known`'s flag and groups, as `latch()` writes it, over a marker that parses as a
   * union), else removing the file. True if either worked. Never throws, and doesn't use the queue: at quit an async change may be in
   * flight. It can't undo the marker, since a change removes only a marker its own read saw. It doesn't retry (it is synchronous), and
   * has no time limit.
   */
  latchSync(known?: LatchKnown): boolean;
}

/** Joins with a forward slash, as Windows takes it and as the tests' fake files are keyed (the same as key-paths.ts does for its folders). */
const join = (dir: string, name: string): string => `${dir.replace(/[\\/]+$/, '')}/${name}`;

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const realTimer = (ms: number, onTimeout: () => void): (() => void) => {
  const handle = setTimeout(onTimeout, ms);
  return () => clearTimeout(handle);
};

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/** What one read of one file found. */
type Found = { kind: 'text'; text: string } | { kind: 'missing' } | { kind: 'error' };

export function createLatchStore(options: LatchStoreOptions): LatchStore {
  const { dir, environment } = options;
  const raw = options.fs;
  if (environment !== 'production') throw new Error('the latch store needs the environment');
  if (typeof options.synthetic !== 'boolean') throw new Error('the latch store needs to know whether the run is simulated');
  const sleep = options.sleep ?? realSleep;
  const opTimeoutMs = options.opTimeoutMs ?? OP_TIMEOUT_MS;
  const startTimer = options.startTimer ?? realTimer;
  const file = join(dir, latchFileName(environment, options.synthetic));
  const tmp = `${file}.tmp`;
  // The two marker names, in the order they are tried.
  const markers = [`${file}.latched`, `${file}.latched2`];

  // How many operations timed out and haven't settled yet (see the header): while it is above zero, changes are refused.
  let stuck = 0;

  /**
   * One async file operation, given up on after `opTimeoutMs`: it rejects with the code `ETIMEDOUT`, which nothing tries again. The hung
   * operation may still finish later, so it is counted in `stuck` from the timeout until it settles (either way).
   */
  function timed<T>(op: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let over = false;
      let timedOut = false;
      const cancel = startTimer(opTimeoutMs, () => {
        if (over) return;
        over = true;
        timedOut = true;
        stuck++;
        reject(Object.assign(new Error('the file operation timed out'), { code: 'ETIMEDOUT' }));
      });
      const done = (settle: () => void): void => {
        if (over) return;
        over = true;
        cancel();
        settle();
      };
      // an operation that settles after its timeout has nothing to report, but it is no longer pending
      const late = (): void => {
        if (timedOut) stuck--;
      };
      let started: Promise<T>;
      try {
        started = op();
      } catch (err) {
        done(() => reject(err));
        return;
      }
      started.then(
        (value) => {
          late();
          done(() => resolve(value));
        },
        (err) => {
          late();
          done(() => reject(err));
        },
      );
    });
  }
  const fs: LatchFileIo = {
    readFile: (p) => timed(() => raw.readFile(p)),
    writeFile: (p, text) => timed(() => raw.writeFile(p, text)),
    rename: (from, to) => timed(() => raw.rename(from, to)),
    unlink: (p) => timed(() => raw.unlink(p)),
    readFileSync: (p) => raw.readFileSync(p),
    writeFileSync: (p, text) => raw.writeFileSync(p, text),
    unlinkSync: (p) => raw.unlinkSync(p),
  };
  // Changes run one at a time, so two never write the same temporary file and none works from a state another has just changed.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };

  /** One file, read up to TRIES times while it fails with anything but "missing" (a transient error such as EBUSY or EPERM may pass). */
  async function find(path: string): Promise<Found> {
    for (let attempt = 1; ; attempt++) {
      try {
        const text = await fs.readFile(path);
        if (typeof text === 'string') return { kind: 'text', text };
      } catch (err) {
        if (codeOf(err) === 'ENOENT') return { kind: 'missing' };
        // a read that timed out is not tried again: it would only hold the queue longer
        if (codeOf(err) === 'ETIMEDOUT') return { kind: 'error' };
      }
      if (attempt >= TRIES) return { kind: 'error' };
      await sleep(RETRY_MS);
    }
  }

  /** What `snapshot` found: the state, and the marker names that were there (a change removes only the markers its own read saw). */
  interface Snapshot {
    read: LatchRead;
    markersSeen: string[];
  }

  async function snapshot(): Promise<Snapshot> {
    const main = await find(file);
    let state: LatchState = closedState();
    let notice: LatchNotice | undefined;
    if (main.kind === 'missing') {
      notice = 'missing';
    } else if (main.kind === 'error') {
      notice = 'unreadable';
    } else {
      const parsed = parseLatch(main.text);
      if (parsed) state = parsed;
      else notice = 'damaged';
    }
    // A temporary file a crash left behind may hold a newer state that never got its rename. Take the stricter of the two, so a leftover
    // can only make the latch tighter.
    const left = await find(tmp);
    if (left.kind === 'text') {
      const parsed = parseLatch(left.text);
      if (parsed) {
        state = {
          latched: state.latched || parsed.latched,
          triggerPending: state.triggerPending || parsed.triggerPending,
          ...mergeHeld(state, parsed),
        };
      } else {
        state = { ...state, latched: true };
        notice ??= 'damaged';
      }
    } else if (left.kind === 'error') {
      // A leftover that can't be read may hold the pending flag or groups, so this is unreadable whatever the main file said: every change refuses.
      state = { ...state, latched: true };
      notice = 'unreadable';
    }
    // A marker (either name) always reads latched, and adds its pending flag and groups. A marker that can't be parsed is damaged
    // (unless the read is already unreadable); one that can't be read is unreadable. A missing one adds nothing.
    const markersSeen: string[] = [];
    for (const name of markers) {
      const mark = await find(name);
      if (mark.kind !== 'missing') markersSeen.push(name);
      if (mark.kind === 'text') {
        const held = parseLatch(mark.text);
        state.latched = true;
        if (held) {
          state.triggerPending = state.triggerPending || held.triggerPending;
          const merged = mergeHeld(state, held);
          state.groups = merged.groups;
          state.groupIndexes = merged.groupIndexes;
        } else if (notice !== 'unreadable') {
          notice = 'damaged';
        }
      } else if (mark.kind === 'error') {
        state.latched = true;
        notice = 'unreadable';
      }
    }
    return { read: notice ? { ...state, notice } : state, markersSeen };
  }

  const read = async (): Promise<LatchRead> => (await snapshot()).read;

  /** An operation tried again while the system says the file is busy or refused (EPERM, EBUSY, EACCES), up to TRIES times, with RETRY_MS between; any other error ends it at once. */
  async function retrying(op: () => Promise<void>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await op();
        return;
      } catch (err) {
        const code = codeOf(err);
        if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt >= TRIES) throw err;
      }
      await sleep(RETRY_MS);
    }
  }

  async function write(state: LatchState): Promise<void> {
    const text = `${JSON.stringify({ version: 2, latched: state.latched, triggerPending: state.triggerPending, groups: state.groups, groupIndexes: state.groupIndexes })}\n`;
    await retrying(() => fs.writeFile(tmp, text));
    await retrying(() => fs.rename(tmp, file));
  }

  /** Removes the file. Safe as a last resort for setting the latch: a missing file reads latched (KaDesk's decision 21), so after this the latch holds across a restart. */
  async function remove(): Promise<void> {
    try {
      await retrying(() => fs.unlink(file));
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') throw err;
    }
  }

  /** Removes a marker, tried again as the other removals are; a marker that is already gone is done. */
  async function removeMarker(name: string): Promise<void> {
    try {
      await retrying(() => fs.unlink(name));
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') throw err;
    }
  }

  /** Removes the temporary file (never the marker), and says nothing if that fails. */
  async function discardTmp(): Promise<void> {
    try {
      await retrying(() => fs.unlink(tmp));
    } catch {
      // best effort only: a stale temporary file is read with the file and can only make the latch tighter
    }
  }

  /**
   * Writes the marker (async), trying the first name, then the second (see the header). True once a name took it. A name that doesn't
   * exist takes it; one that exists and parses is written over with the union; one that can't be read or doesn't parse is left alone;
   * a write that fails for good moves on to the next name.
   */
  async function writeMarker(known: LatchKnown): Promise<boolean> {
    for (const name of markers) {
      const found = await find(name);
      if (found.kind === 'error') continue;
      let held: LatchState | undefined;
      if (found.kind === 'text') {
        held = parseLatch(found.text);
        if (!held) continue;
      }
      const state = markerState(known, held);
      if (!isLatchState(state)) continue;
      try {
        await retrying(() => fs.writeFile(name, markerText(state)));
        return true;
      } catch {
        // this name can't take it: try the next
      }
    }
    return false;
  }

  /** The same, synchronously, for quit: no retries, no time limit, never throws. */
  function writeMarkerSync(known: LatchKnown): boolean {
    for (const name of markers) {
      let held: LatchState | undefined;
      try {
        held = parseLatch(fs.readFileSync(name));
        if (!held) continue;
      } catch (err) {
        if (codeOf(err) !== 'ENOENT') continue;
      }
      const state = markerState(known, held);
      if (!isLatchState(state)) continue;
      try {
        fs.writeFileSync(name, markerText(state));
        return true;
      } catch {
        // this name can't take it: try the next
      }
    }
    return false;
  }

  /**
   * One read-modify-write (run inside the queue). It refuses, without writing, when the file can't be read for now: it may hold a latch and
   * groups that a write would lose. After a write or rename that failed it removes the temporary file it left, so that a half-written
   * state doesn't latch later in silence, but only when `cleanUp` is set and both the state read and the state being written are
   * unlatched (a plain group or flag change on an unlatched file): in any other case the leftover may be what holds the latch.
   *
   * Once the rename has succeeded, every marker this change's read saw (both names) is removed: the state written already includes them.
   * If a removal fails, a latched change goes on (the marker only tightens, and the next change tries again), but a re-arm (an
   * unlatched write) is rejected, and the state still reads latched.
   */
  async function apply(next: (current: LatchRead) => LatchState, cleanUp: boolean): Promise<void> {
    const { read: current, markersSeen } = await snapshot();
    if (current.notice === 'unreadable') throw new Error('the latch file can not be read');
    const state = next(current);
    if (!isLatchState(state)) throw new Error('not a latch state');
    try {
      await write(state);
    } catch (err) {
      if (cleanUp && !current.latched && !state.latched) await discardTmp();
      // A re-arm that failed may still land: a rename that timed out can complete after this rejection and leave the file "not
      // latched" while main was told the re-arm failed. A latched marker written now outlives that, so the next read stays latched
      // until a later change whose read sees the marker writes the state again (docs/stopping.md, "The latch file").
      if (current.latched && !state.latched) {
        try {
          await writeMarker({ triggerPending: current.triggerPending, groups: current.groups, groupIndexes: current.groupIndexes });
        } catch {
          // best effort: the rejection below still keeps main latched in memory
        }
      }
      throw err;
    }
    let notRemoved = false;
    for (const name of markersSeen) {
      try {
        await removeMarker(name);
      } catch {
        notRemoved = true;
      }
    }
    if (notRemoved && !state.latched) throw new Error('the latch marker could not be removed');
  }

  /** A change through `apply`; refused, touching no file, while an operation that timed out is still pending (see the header). */
  const change = (next: (current: LatchRead) => LatchState): Promise<void> =>
    serial(async () => {
      if (stuck > 0) throw new Error('a file operation is still pending');
      await apply(next, true);
    });

  return {
    load: () => serial(read),
    latch: (known) =>
      serial(async () => {
        const kept = cleanKnown(known);
        // While an operation that timed out is still pending the normal change is skipped: its late rename or write could land anywhere.
        if (stuck === 0) {
          try {
            await apply((c) => ({ latched: true, triggerPending: c.triggerPending || kept.triggerPending, ...mergeHeld(c, kept) }), false);
            return 'file';
          } catch {
            // The normal change failed (a locked file, a full disk, a refused rename). Two fall backs follow, in this order. Neither can clear a latch.
          }
        }
        // The marker, written without reading the main file first. Safe: the next read takes the stricter of it, the leftover and the file,
        // so the latch holds; the main file, with its groups, is not written over; the leftover (which may hold the only copy of the pending
        // flag or the groups) is not written over either; and a failed or half-written marker reads latched.
        if (await writeMarker(kept)) return 'marker';
        // Last resort: remove the main file. Safe: a missing file reads latched (KaDesk's decision 21). It loses the groups, which is why it comes last.
        await remove();
        return 'removed';
      }),
    rearm: () =>
      change((c) => {
        // Step 2 of the kill switch clears the flag once Kalshi confirms every trigger (`setTriggerPending(false)`), and only then re-arms.
        if (c.triggerPending) throw new Error('a trigger is still pending');
        return { latched: false, triggerPending: false, groups: c.groups, groupIndexes: c.groupIndexes };
      }),
    setTriggerPending: (on) => {
      if (typeof on !== 'boolean') return Promise.reject(new Error('the trigger-pending flag is true or false'));
      return change((c) => ({ latched: on || c.latched, triggerPending: on, groups: c.groups, groupIndexes: c.groupIndexes }));
    },
    addGroup: (id, exchangeIndex) => {
      if (!isExchangeIndex(exchangeIndex)) return Promise.reject(new Error('the exchange index is a whole number from 0 to 1000'));
      // an ID already held keeps its index: the same one is a no-op, another is refused (an ID never changes index)
      return change((c) => {
        if (c.groups.includes(id) && c.groupIndexes[id] !== exchangeIndex) throw new Error('the order group is already held on another exchange index');
        return c.groups.includes(id)
          ? { latched: c.latched, triggerPending: c.triggerPending, groups: c.groups, groupIndexes: c.groupIndexes }
          : { latched: c.latched, triggerPending: c.triggerPending, groups: [...c.groups, id], groupIndexes: { ...c.groupIndexes, [id]: exchangeIndex } };
      });
    },
    removeGroup: (id) =>
      change((c) => ({
        latched: c.latched,
        triggerPending: c.triggerPending,
        groups: c.groups.filter((g) => g !== id),
        groupIndexes: Object.fromEntries(Object.entries(c.groupIndexes).filter(([g]) => g !== id)),
      })),
    latchSync: (known) => {
      try {
        if (writeMarkerSync(cleanKnown(known))) return true;
      } catch {
        // fall back to removing the file
      }
      try {
        fs.unlinkSync(file);
        return true;
      } catch (err) {
        // a file that is already gone reads latched too
        return codeOf(err) === 'ENOENT';
      }
    },
  };
}
