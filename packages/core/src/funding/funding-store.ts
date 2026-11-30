/**
 * The funding journal: the write-ahead record of every cash move between exchange shards (docs/order-entry.md, "As built (shard
 * funding)"). A move is written here, flushed to disk, BEFORE its request is sent; the day's total and the restart's lookup read it.
 * The safety of the file is `JsonFileStore`'s (temporary file, flush, rename; `.bak` copies; a damaged file kept as `.bad`); what is
 * here is the shape of the entries and the rules:
 *  - `append` and `update` resolve only once the change is on disk. A change that could not be written is undone in memory and
 *    REJECTS: the caller then sends nothing (or, for an update, treats the outcome as unknown). A journal that can't be read
 *    rejects every call too.
 *  - `todayMovedMicro(date)` counts every entry of that date except the `refused` ones. A refusal gives its amount back only when
 *    it proves nothing moved, and the store lets only an entry that was never sent (`intended`) become `refused`; `unknown` and
 *    `lost` stay counted, as does `intended` (it may have been sent). So does `failed` (the owner's 14a, decision 28): Kalshi refused
 *    the move after it was requested and nothing moved, but a Kalshi that keeps failing then gets only the day's maximum in tries.
 *  - `complete`, `refused` and `failed` are final: such an entry never changes again.
 *  - The date never goes back: `dateFor(now)` is the PC's local date, or the latest date any move was recorded against when that
 *    is later, so a clock set back never opens a new day. The latest date is kept in the file, so pruning can't lose it.
 *  - A journal that was RESTORED from a backup (up to an hour old: recent moves may be missing) or STARTED EMPTY after damage no
 *    longer knows the day's total. The first call of that start therefore writes `blockedDate` (the date the next move would count
 *    against) and waits for it to be on disk; `movesBlocked(date)` is true for that date, also after a restart, and a later date
 *    unblocks it (dates never go back, and `dateFor` never gives a date before `blockedDate`). A journal that can't write that
 *    refuses every call. A fresh journal (no file) blocks nothing.
 *  - Entries older than 14 days are pruned (Kalshi's list and the ledger hold the record); an entry still unresolved is kept. "Older"
 *    is counted back from the journal's own latest entry, never from the wall clock, so a clock set far forward can't empty the journal.
 *  - `unresolved()` is what the restart's lookup resolves first: `intended`, `accepted` and `unknown`.
 *  - `pendingOutMicro(shard, nowMs)` is the cash a shard has sent away that its balance may not show yet; `lastCompleteTo(shard)` is when
 *    cash last arrived there; `blockDate(date)` blocks moves for a date as a damaged journal does (the watch found a transfer that
 *    differs from the journal).
 *
 * Errors the caller may be told about are `FundingStoreError`s, whose messages are fixed phrases. Nothing here logs an amount, an ID
 * or a shard.
 */
import { pcLocalDate } from '../ledger/order-reconciler';
import { JsonFileStore, type StoreNotice } from '../json-file-store';
import { JOURNAL_KEEP_MS, SETTLE_MS } from './limits';

export type MoveWhy = 'floor' | 'order';
/** `failed`: Kalshi reported the transfer `failed` (decision 28): refused after it was requested, its amount back on the source shard. */
export type MoveState = 'intended' | 'accepted' | 'complete' | 'refused' | 'unknown' | 'lost' | 'failed';

const WHYS: readonly MoveWhy[] = ['floor', 'order'];
const STATES: readonly MoveState[] = ['intended', 'accepted', 'complete', 'refused', 'unknown', 'lost', 'failed'];
/** An entry in one of these states never changes again. */
const FINAL: readonly MoveState[] = ['complete', 'refused', 'failed'];
const FILE_VERSION = 1;
/** The backups are refreshed at most this often by a change (the journal changes at every move; a copy of a small file hourly is enough). */
const BACKUP_EVERY_MS = 60 * 60 * 1000;
const UNRESOLVED: readonly MoveState[] = ['intended', 'accepted', 'unknown'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[\x21-\x7e]{1,64}$/;
/** A code: Kalshi's, or a fixed word of ours; printable characters only (the caller keeps it to plain words). */
const CODE = /^[!-~]{1,80}$/;

export class FundingStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FundingStoreError';
  }
}

export interface MoveEntry {
  /** The UUID sent as Kalshi's `client_transfer_id`; the journal's key. */
  clientTransferId: string;
  /** The shard the cash leaves and the shard it goes to. */
  from: number;
  to: number;
  /** In micro-dollars: a whole number of centicents. */
  amountMicro: number;
  /** The date the move counts against (`dateFor` at the time it was asked for). */
  localDate: string;
  requestedAtMs: number;
  why: MoveWhy;
  state: MoveState;
  /** Kalshi's id, once the request was accepted. */
  transferId?: string;
  completeAtMs?: number;
  /** Kalshi's plain-word code of a refusal, or a fixed word of ours (`stopped`). */
  code?: string;
}

/** What `append` takes: a move is always written `intended` (never sent yet); the state may be left out or be `intended`, nothing else. */
export type NewMoveEntry = Omit<MoveEntry, 'state'> & { state?: 'intended' };

/** What `update` may change; the rest of an entry is fixed once written. */
export interface MovePatch {
  state?: MoveState;
  transferId?: string;
  completeAtMs?: number;
  code?: string;
}

interface FileShape {
  version: number;
  /** The latest date any move was recorded against (kept when old entries are pruned). */
  latestDate?: string;
  /** The date on which no move may be made: the journal's record of the day was lost (restored from a backup, or started empty). */
  blockedDate?: string;
  entries: MoveEntry[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isShard = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isAmount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v % 100 === 0;

/** A valid entry from stored data, or undefined. Optional fields that are present must be usable. */
function parseEntry(v: unknown): MoveEntry | undefined {
  if (!isObject(v)) return undefined;
  const { clientTransferId, from, to, amountMicro, localDate, requestedAtMs, why, state, transferId, completeAtMs, code } = v;
  if (typeof clientTransferId !== 'string' || !ID.test(clientTransferId)) return undefined;
  if (!isShard(from) || !isShard(to) || from === to || !isAmount(amountMicro)) return undefined;
  if (typeof localDate !== 'string' || !DATE.test(localDate) || !isTime(requestedAtMs)) return undefined;
  if (!WHYS.includes(why as MoveWhy) || !STATES.includes(state as MoveState)) return undefined;
  if (transferId !== undefined && (typeof transferId !== 'string' || !ID.test(transferId))) return undefined;
  if (completeAtMs !== undefined && !isTime(completeAtMs)) return undefined;
  if (code !== undefined && (typeof code !== 'string' || !CODE.test(code))) return undefined;
  const entry: MoveEntry = { clientTransferId, from, to, amountMicro, localDate, requestedAtMs, why: why as MoveWhy, state: state as MoveState };
  if (transferId !== undefined) entry.transferId = transferId;
  if (completeAtMs !== undefined) entry.completeAtMs = completeAtMs;
  if (code !== undefined) entry.code = code;
  return entry;
}

/** The data in a file's text; undefined when it isn't a journal, or has an entry that isn't usable or is repeated (damage: set aside, the owner told). */
function parseFile(text: string): FileShape | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(raw) || raw.version !== FILE_VERSION || !Array.isArray(raw.entries)) return undefined;
  if (raw.latestDate !== undefined && (typeof raw.latestDate !== 'string' || !DATE.test(raw.latestDate))) return undefined;
  const entries: MoveEntry[] = [];
  const seen = new Set<string>();
  for (const e of raw.entries) {
    const entry = parseEntry(e);
    if (entry === undefined || seen.has(entry.clientTransferId)) return undefined;
    seen.add(entry.clientTransferId);
    entries.push(entry);
  }
  if (raw.blockedDate !== undefined && (typeof raw.blockedDate !== 'string' || !DATE.test(raw.blockedDate))) return undefined;
  return {
    version: FILE_VERSION,
    ...(raw.latestDate !== undefined ? { latestDate: raw.latestDate } : {}),
    ...(raw.blockedDate !== undefined ? { blockedDate: raw.blockedDate } : {}),
    entries,
  };
}

const copyData = (d: FileShape): FileShape => ({
  version: d.version,
  ...(d.latestDate !== undefined ? { latestDate: d.latestDate } : {}),
  ...(d.blockedDate !== undefined ? { blockedDate: d.blockedDate } : {}),
  entries: d.entries.map((e) => ({ ...e })),
});

export interface FundingStoreOptions {
  dir: string;
  /** The file's name. Default `journal.json`. */
  file?: string;
  log?: (line: string) => void;
  readRetryMs?: number;
  writeRetryPausesMs?: readonly number[];
  renameFile?: (from: string, to: string) => Promise<void>;
  /** The time in ms (tests set it). */
  now?: () => number;
  /** The PC's local date of a time (tests set it). */
  localDate?: (ms: number) => string;
}

export class FundingStore extends JsonFileStore<FileShape> {
  private lastBackup = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;
  private readonly localDate: (ms: number) => string;

  constructor(o: FundingStoreOptions) {
    super({
      dir: o.dir,
      file: o.file ?? 'journal.json',
      empty: () => ({ version: FILE_VERSION, entries: [] }),
      parse: parseFile,
      copy: copyData,
      fail: (message) => new FundingStoreError(message),
      unreadableMessage: 'the funding journal could not be read',
      logPrefix: 'funding journal',
      log: o.log,
      readRetryMs: o.readRetryMs,
      writeRetryPausesMs: o.writeRetryPausesMs,
      renameFile: o.renameFile,
      // The journal decides how much may still be moved today: an older copy that was restored in its place must be told to the owner.
      noticeWhenMainIsMissing: true,
    });
    this.now = o.now ?? Date.now;
    this.localDate = o.localDate ?? pcLocalDate;
  }

  /**
   * Writes a new entry, always `intended` (the state may be left out or be `intended`; any other rejects, nothing written), and
   * resolves with it once it is on disk. Rejects, with nothing kept, when the entry isn't usable, its id is already there, or the
   * file could not be written or read: the caller then sends no request.
   */
  append(input: NewMoveEntry): Promise<MoveEntry> {
    const entry = input.state === undefined || input.state === 'intended' ? parseEntry({ ...input, state: 'intended' }) : undefined;
    if (entry === undefined) return Promise.reject(new FundingStoreError('that is not a usable funding entry'));
    let backedUp = false;
    return this.change(
      () => {
        if (this.data.entries.some((e) => e.clientTransferId === entry.clientTransferId)) throw new FundingStoreError('that funding entry exists');
        this.data.entries.push(entry);
        if (this.data.latestDate === undefined || entry.localDate > this.data.latestDate) this.data.latestDate = entry.localDate;
        this.prune();
        backedUp = this.askBackup();
      },
      () => {
        if (backedUp) this.lastBackup = this.now();
        return { ...entry };
      },
    );
  }

  /**
   * Changes an entry's state, Kalshi's id, completion time or code, and resolves with the entry once the change is on disk; rejects,
   * with the entry as it was, when it can't be written. Rules: an entry that is `complete`, `refused` or `failed` never changes again; only an
   * `intended` entry (never sent) can become `refused`, so a refusal that gives the amount back is never made on a move that may
   * have gone out; nothing goes back to `intended`.
   */
  update(clientTransferId: string, patch: MovePatch): Promise<MoveEntry> {
    let updated: MoveEntry = { clientTransferId, from: 0, to: 0, amountMicro: 0, localDate: '', requestedAtMs: 0, why: 'floor', state: 'intended' };
    return this.change(
      () => {
        const entry = this.data.entries.find((e) => e.clientTransferId === clientTransferId);
        if (entry === undefined) throw new FundingStoreError('no such funding entry');
        const next = parseEntry({ ...entry, ...definedOnly(patch) });
        if (next === undefined) throw new FundingStoreError('that is not a usable funding change');
        if (FINAL.includes(entry.state)) {
          if (next.state !== entry.state) throw new FundingStoreError('that funding entry is final');
        }
        if (next.state !== entry.state) {
          if (next.state === 'intended') throw new FundingStoreError('a funding entry cannot go back to intended');
          if (next.state === 'refused' && entry.state !== 'intended') throw new FundingStoreError('only an unsent funding entry can be refused');
        }
        // A final entry's other fields stay as they were too.
        if (FINAL.includes(entry.state)) {
          if (next.transferId !== entry.transferId || next.completeAtMs !== entry.completeAtMs || next.code !== entry.code) {
            throw new FundingStoreError('that funding entry is final');
          }
        }
        Object.assign(entry, next);
        updated = { ...entry };
        this.prune();
      },
      () => {
        return updated;
      },
    );
  }

  /** The entry with this id, if there is one. */
  get(clientTransferId: string): Promise<MoveEntry | undefined> {
    return this.read(() => {
      const e = this.data.entries.find((x) => x.clientTransferId === clientTransferId);
      return e && { ...e };
    });
  }

  /** Every entry, oldest first. */
  entries(): Promise<MoveEntry[]> {
    return this.read(() => this.data.entries.map((e) => ({ ...e })));
  }

  /** What is counted against the day `localDate`: every entry of that date but the refused ones (unknown, lost, failed and intended stay counted). */
  todayMovedMicro(localDate: string): Promise<number> {
    return this.read(() => this.data.entries.reduce((sum, e) => (e.localDate === localDate && e.state !== 'refused' ? sum + e.amountMicro : sum), 0));
  }

  /**
   * The date a move asked for at `nowMs` counts against: the PC's local date, or the latest date recorded when that is later (a
   * clock set back never opens a new day). Rejects when the journal can't be read or the clock gives no date.
   */
  dateFor(nowMs: number): Promise<string> {
    return this.read(() => {
      const today = this.localDate(nowMs);
      if (typeof today !== 'string' || !DATE.test(today)) throw new FundingStoreError('the date could not be read');
      const latest = this.data.latestDate;
      return latest !== undefined && latest > today ? latest : today;
    });
  }

  /** Whether no move may be made on `localDate`: the journal lost its record of that day. Only that date; a later one is free. */
  movesBlocked(localDate: string): Promise<boolean> {
    return this.read(() => this.data.blockedDate !== undefined && this.data.blockedDate === localDate);
  }

  /** The entries a restart resolves first (intended, accepted, unknown), oldest first. */
  unresolved(): Promise<MoveEntry[]> {
    return this.read(() => this.data.entries.filter((e) => UNRESOLVED.includes(e.state)).map((e) => ({ ...e })));
  }

  /**
   * The cash `shard` has sent away that its balance may not show yet: the sum of `amountMicro` of the entries with `from === shard` in
   * state `intended`, `accepted` or `unknown` (possibly sent, not final), plus `complete` ones whose `completeAtMs` is within
   * `SETTLE_MS` of `nowMs` (the money left, but Kalshi's balance may lag). A `failed` entry isn't counted: its amount is back on its source.
   * Rejects when the journal can't be read.
   */
  pendingOutMicro(shard: number, nowMs: number): Promise<number> {
    return this.read(() =>
      this.data.entries.reduce((sum, e) => {
        if (e.from !== shard) return sum;
        const pending = UNRESOLVED.includes(e.state) || (e.state === 'complete' && e.completeAtMs !== undefined && e.completeAtMs > nowMs - SETTLE_MS);
        return pending ? sum + e.amountMicro : sum;
      }, 0),
    );
  }

  /** The latest `completeAtMs` of a `complete` move to `shard`, or undefined when none. Rejects when the journal can't be read. */
  lastCompleteTo(shard: number): Promise<number | undefined> {
    return this.read(() => {
      let latest: number | undefined;
      for (const e of this.data.entries) {
        if (e.to === shard && e.state === 'complete' && e.completeAtMs !== undefined && (latest === undefined || e.completeAtMs > latest)) latest = e.completeAtMs;
      }
      return latest;
    });
  }

  /**
   * Blocks moves for `localDate`, exactly as a damaged journal does (the journal can no longer vouch for that day's total): `movesBlocked`
   * answers true for it, also after a restart and after pruning, and the latest date is kept with it. A later block date replaces an
   * earlier one; an earlier one never lowers it. Resolves once it is on disk; rejects for a date that isn't one, or when it can't be written.
   */
  blockDate(localDate: string): Promise<void> {
    if (typeof localDate !== 'string' || !DATE.test(localDate)) return Promise.reject(new FundingStoreError('that is not a usable date'));
    return this.change(
      () => {
        if (this.data.blockedDate === undefined || localDate > this.data.blockedDate) this.data.blockedDate = localDate;
        if (this.data.latestDate === undefined || localDate > this.data.latestDate) this.data.latestDate = localDate;
        this.backupDue = true; // the journal as it is now is worth keeping
      },
      () => undefined,
    );
  }

  /**
   * Whether this start's journal came from a backup or started empty (a damaged file was set aside as `.bad`): the owner is told.
   * The block on moves is `movesBlocked`, which outlives this notice (a restart no longer sees the damage).
   */
  async restoreNotice(): Promise<StoreNotice | undefined> {
    return this.read(() => this.notice);
  }

  private blockEnsured: Promise<void> | undefined;

  /**
   * Once per start: reads the journal and, when it was restored or started empty, writes `blockedDate` (and the latest date with it,
   * so `dateFor` can't go back past it) before any other call goes on. A failure is not kept: the next call tries again.
   */
  private ensureBlock(): Promise<void> {
    if (!this.blockEnsured) {
      const attempt = (async () => {
        await this.load();
        if (this.notice === undefined) return;
        await super.change(
          () => {
            const today = this.localDate(this.now());
            if (typeof today !== 'string' || !DATE.test(today)) throw new FundingStoreError('the date could not be read');
            const latest = this.data.latestDate;
            const date = latest !== undefined && latest > today ? latest : today;
            if (this.data.blockedDate === undefined || date > this.data.blockedDate) this.data.blockedDate = date;
            this.data.latestDate = date;
            this.backupDue = true; // the journal as it is now is worth keeping
          },
          () => undefined,
        );
      })();
      this.blockEnsured = attempt;
      attempt.catch(() => {
        if (this.blockEnsured === attempt) this.blockEnsured = undefined;
      });
    }
    return this.blockEnsured;
  }

  protected override read<T>(result: () => T | Promise<T>): Promise<T> {
    return this.ensureBlock().then(() => super.read(result));
  }

  protected override change<T>(apply: () => void, result: () => T): Promise<T> {
    return this.ensureBlock().then(() => super.change(apply, result));
  }

  override async flush(): Promise<void> {
    await this.blockEnsured?.catch(() => undefined);
    await super.flush();
  }

  /**
   * Removes entries older than the keep time, except those still unresolved. Runs inside a change. The time is counted back from the
   * journal's own latest entry, not the wall clock: a clock set far forward then can't empty the journal (and with it the day's total).
   */
  private prune(): void {
    let latest = Number.NEGATIVE_INFINITY;
    for (const e of this.data.entries) if (e.requestedAtMs > latest) latest = e.requestedAtMs;
    const cutoff = latest - JOURNAL_KEEP_MS;
    this.data.entries = this.data.entries.filter((e) => e.requestedAtMs >= cutoff || UNRESOLVED.includes(e.state));
  }

  /** Asks for the backups to be refreshed when they were not within the hour; true when it did. Runs inside a change. */
  private askBackup(): boolean {
    if (this.now() - this.lastBackup < BACKUP_EVERY_MS) return false;
    this.backupDue = true;
    return true;
  }
}

/** The fields of a patch that are given (an `undefined` field means "leave it"). */
function definedOnly(patch: MovePatch): MovePatch {
  const out: MovePatch = {};
  if (patch.state !== undefined) out.state = patch.state;
  if (patch.transferId !== undefined) out.transferId = patch.transferId;
  if (patch.completeAtMs !== undefined) out.completeAtMs = patch.completeAtMs;
  if (patch.code !== undefined) out.code = patch.code;
  return out;
}
