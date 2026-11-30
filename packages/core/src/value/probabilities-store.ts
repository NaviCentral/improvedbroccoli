/**
 * The owner's probabilities: `probabilities.json` in the data folder holds, per event, the
 * fair-probability method the owner chose and the probability they gave each market, in tenths of a percent (455 is 45.5%).
 * Entries of settled events are kept: the file is the owner's record, and nothing here knows which events have settled.
 *
 *   {"v":1,"events":{"<eventTicker>":{"method":"power","markets":{"<marketTicker>":455}}}}
 *
 * The safety of the file is `JsonFileStore`'s, the same as the followed series'. What is here is the shape of the data, the 1 MB
 * limit and the changes. The history of every change is `probabilities-history.ts`'s, not this file's.
 */
import { FAIR_METHODS, MAX_OWNER_PROBABILITY, MAX_PROBABILITY_VALUES, isTicker, type FairMethod, type OwnerProbability } from '@improvedbroccoli/protocol';
import { JsonFileStore, type StoreNotice } from '../json-file-store';

export const PROBABILITIES_FILE = 'probabilities.json';
/** The most the file may hold: a change that would grow it past this is refused, while one that doesn't grow it is always allowed. */
export const MAX_PROBABILITIES_BYTES = 1_000_000;
/** The method of an event the owner has not chosen one for. */
export const DEFAULT_METHOD: FairMethod = 'power';
const FILE_VERSION = 1;

export class ProbabilitiesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProbabilitiesError';
  }
}

/** One event's side of the file. `values` is by market ticker, in tenths of a percent. */
export interface EventState {
  method: FairMethod;
  values: ReadonlyMap<string, number>;
}

interface EventEntry {
  method: FairMethod;
  markets: Map<string, number>;
}

/**
 * The file's data. Maps rather than plain objects because a ticker is a key the market data chooses (`constructor` is a valid
 * ticker); `toJSON` is what `JsonFileStore` writes.
 */
class FileData {
  constructor(readonly events: Map<string, EventEntry>) {}

  toJSON(): unknown {
    const events: Record<string, { method: FairMethod; markets: Record<string, number> }> = {};
    for (const [event, entry] of this.events) events[event] = { method: entry.method, markets: Object.fromEntries(entry.markets) };
    return { v: FILE_VERSION, events };
  }

  copy(): FileData {
    return new FileData(new Map([...this.events].map(([event, entry]) => [event, { method: entry.method, markets: new Map(entry.markets) }])));
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isValue = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_OWNER_PROBABILITY;
const isMethod = (v: unknown): v is FairMethod => typeof v === 'string' && (FAIR_METHODS as readonly string[]).includes(v);
const sizeOf = (data: FileData): number => Buffer.byteLength(JSON.stringify(data), 'utf8');
const stateOf = (entry: EventEntry): EventState => ({ method: entry.method, values: new Map(entry.markets) });
const isDefaultEmpty = (entry: EventEntry): boolean => entry.markets.size === 0 && entry.method === DEFAULT_METHOD;

function hasOnly(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => own.includes(k));
}

/**
 * The data in a file's text; undefined if it is not a probabilities file. Strict: one entry that is not usable makes the whole file
 * damage (it is then set aside and the backups tried), rather than dropping the entry. A probability dropped silently would show
 * the owner a different number than the one they typed, and the next save would make the loss permanent.
 */
function parseFile(text: string): FileData | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(raw) || !hasOnly(raw, ['v', 'events']) || raw.v !== FILE_VERSION || !isObject(raw.events)) return undefined;
  const events = new Map<string, EventEntry>();
  for (const [event, e] of Object.entries(raw.events)) {
    if (!isTicker(event) || !isObject(e) || !hasOnly(e, ['method', 'markets']) || !isMethod(e.method) || !isObject(e.markets)) return undefined;
    const markets = new Map<string, number>();
    for (const [market, value] of Object.entries(e.markets)) {
      if (!isTicker(market) || !isValue(value)) return undefined;
      markets.set(market, value);
    }
    const entry = { method: e.method, markets };
    // An entry that says nothing is the same as none; it isn't kept in memory, so it leaves the file with the next change.
    if (!isDefaultEmpty(entry)) events.set(event, entry);
  }
  return new FileData(events);
}

/** One market whose value changed: what it is now (null: cleared). */
export interface ValueChange {
  marketTicker: string;
  value: number | null;
}

/** Thrown by a change that turned out to change nothing, to make `JsonFileStore.change` leave the file alone. Never leaves this module. */
class NothingChanged extends Error {}

export interface ProbabilitiesStoreOptions {
  dir: string;
  log?: (line: string) => void;
  file?: string;
  readRetryMs?: number;
  renameFile?: (from: string, to: string) => Promise<void>;
}

export class ProbabilitiesStore extends JsonFileStore<FileData> {
  constructor(o: ProbabilitiesStoreOptions) {
    super({
      dir: o.dir,
      file: o.file ?? PROBABILITIES_FILE,
      empty: () => new FileData(new Map()),
      parse: parseFile,
      copy: (d) => d.copy(),
      fail: (message) => new ProbabilitiesError(message),
      unreadableMessage: 'the saved probabilities could not be read',
      logPrefix: 'probabilities',
      // Like the settings: a deleted main file with a backup beside it is told to the owner, not read as "gave no probabilities".
      noticeWhenMainIsMissing: true,
      log: o.log,
      readRetryMs: o.readRetryMs,
      renameFile: o.renameFile,
    });
  }

  /** Every event that has an entry (one that says nothing has none), and where the data came from if it was not the main file. */
  all(): Promise<{ events: Map<string, EventState>; notice?: StoreNotice }> {
    return this.read(() => ({
      events: new Map([...this.data.events].map(([event, entry]) => [event, stateOf(entry)])),
      ...(this.notice ? { notice: this.notice } : {}),
    }));
  }

  /**
   * Saves the values together or not at all. `changes` holds only the markets whose value is not what it was, and `state` is the
   * event's after. A call that changes nothing writes nothing (not even the same file again) and has no changes.
   */
  async setValues(eventTicker: string, values: readonly OwnerProbability[]): Promise<{ changes: ValueChange[]; state: EventState }> {
    const changes: ValueChange[] = [];
    const { state } = await this.edit(eventTicker, (entry) => {
      if (!Array.isArray(values) || values.length > MAX_PROBABILITY_VALUES) throw new ProbabilitiesError(`at most ${MAX_PROBABILITY_VALUES} probabilities can be set at once`);
      const seen = new Set<string>();
      for (const v of values) {
        if (!isObject(v) || !isTicker(v.marketTicker)) throw new ProbabilitiesError('that is not a market');
        if (v.value !== null && !isValue(v.value)) throw new ProbabilitiesError('that is not a usable probability');
        // Two values for one market would leave "which one was meant" to the order; refuse rather than guess.
        if (seen.has(v.marketTicker)) throw new ProbabilitiesError('a market was given twice');
        seen.add(v.marketTicker);
      }
      for (const { marketTicker, value } of values) {
        if (value === null) {
          if (entry.markets.delete(marketTicker)) changes.push({ marketTicker, value: null });
        } else if (entry.markets.get(marketTicker) !== value) {
          entry.markets.set(marketTicker, value);
          changes.push({ marketTicker, value });
        }
      }
      return changes.length > 0;
    });
    return { changes, state };
  }

  /** Saves the event's method; `changed` is false (and nothing is written) when it already was that one. */
  async setMethod(eventTicker: string, method: FairMethod): Promise<{ changed: boolean; state: EventState }> {
    return this.edit(eventTicker, (entry) => {
      if (!isMethod(method)) throw new ProbabilitiesError('that is not a method');
      if (entry.method === method) return false;
      entry.method = method;
      return true;
    });
  }

  /**
   * One change to one event's entry. `mutate` edits the entry (a new one if the event has none) and says whether it changed
   * anything. Whatever it throws, and a file that would pass the size limit, undoes the whole change in memory.
   */
  private async edit(eventTicker: string, mutate: (entry: EventEntry) => boolean): Promise<{ changed: boolean; state: EventState }> {
    let state: EventState = { method: DEFAULT_METHOD, values: new Map() };
    try {
      await this.change(
        () => {
          if (!isTicker(eventTicker)) throw new ProbabilitiesError('that is not an event');
          const sizeBefore = sizeOf(this.data);
          const entry = this.data.events.get(eventTicker) ?? { method: DEFAULT_METHOD, markets: new Map<string, number>() };
          const changed = mutate(entry);
          state = stateOf(entry);
          if (!changed) throw new NothingChanged();
          if (isDefaultEmpty(entry)) this.data.events.delete(eventTicker);
          else this.data.events.set(eventTicker, entry);
          const sizeAfter = sizeOf(this.data);
          // A change that makes the file no bigger (a clear, a smaller number) is always allowed, even for a file already over the
          // limit (a hand-edited one): refusing it would leave the owner no way to make the file smaller.
          if (sizeAfter > MAX_PROBABILITIES_BYTES && sizeAfter > sizeBefore) throw new ProbabilitiesError('the probabilities file is full');
          // Every real change refreshes the backups: the owner can undo a slip by hand from the version before.
          this.backupDue = true;
        },
        () => undefined,
      );
    } catch (err) {
      if (err instanceof NothingChanged) return { changed: false, state };
      throw err;
    }
    return { changed: true, state };
  }
}
