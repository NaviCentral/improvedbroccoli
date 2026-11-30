import { isExchangeIndex } from './latch';
import type { LatchRead, LatchStore } from './latch';

/**
 * Main's one latch, in memory (docs/stopping.md, "The kill switch and the latch"): what `init` and the core's `latch` messages say comes
 * from here, never from a snapshot read once. It starts latched and is cleared only by a start-up load that says exactly `false`, or by
 * the owner's re-arm once that is saved.
 *
 * A latch is never lost to a slower step: `latch()` bumps a counter, and a re-arm or the start-up load that began before it never clears
 * memory afterwards. A latch whose save failed is held in memory and saved again in the background until it is saved, the owner re-arms,
 * or the app quits (where the store's synchronous attempt is the last chance). The same goes for the pending flag: a flag whose save
 * failed is never counted as saved, and is re-sent (either way) until the file holds memory's value. A group change whose save failed is kept too
 * (a later call for the same ID cancels an earlier one) and re-sent until saved. A latch save that answers `removed` (the file was removed and no
 * marker could be written) leaves the flag and the groups unsaved: they are re-sent the same way.
 */
export interface LatchHolder {
  /** Synchronous: what `init` sends at every core start. Latched until the start-up load says otherwise. */
  isLatched(): boolean;
  /**
   * One-shot: a second call does nothing. A failure, or anything but a clean `latched: false`, keeps it latched; a `latch()` during the load wins.
   * The groups: the file's, plus the adds and minus the removes made meanwhile. When the read is `unreadable`, it is read again in the
   * background (1 s, doubling to 30 s) until a read isn't, and the groups and the flag are merged in then; the latch never changes by it.
   */
  loadAtStart(): Promise<void>;
  /** Memory first (synchronously), then the save. Resolves true once saved, false if not yet: then it retries in the background (1 s, doubling to 30 s) until saved, a re-arm, or quit. Never rejects. */
  latch(): Promise<boolean>;
  /** Whether a latch in memory still waits for its save, or memory's flag is not saved yet, or a group change is not (for step 2's marker). */
  saving(): boolean;
  /**
   * Stops any background retry and waits for one in flight, then saves; clears memory only if no `latch()` came during the save and no trigger is
   * pending. Rejects (fixed phrase) when not cleared or not saved; 'a trigger is still pending' while memory's flag is true, before and after the save.
   */
  rearm(): Promise<void>;
  onChange(listener: (latched: boolean) => void): () => void;
  /** The live order groups' IDs as main holds them: from the start-up load, then each add or remove. Empty until step 8 reports groups. A copy. */
  groups(): string[];
  /**
   * The groups the latch file is known to hold: `groups()` minus every group whose add is not saved yet (in flight, or failed and waiting for
   * the background retry), in the same order, as a copy. A group the file held at load, or an add that resolved true or that the retry saved, is in it.
   * This is what `init` hands a core at its fork: memory-only groups are never given to a core as saved.
   */
  savedGroups(): string[];
  /** The exchange index of each group `savedGroups()` holds (Kenning's decision 39): what `init` hands a core beside the IDs. A group whose index is not known is left out. */
  savedGroupIndexes(): Record<string, number>;
  /** The exchange index main holds for a group, or undefined when the ID isn't held (or its index isn't known: the calls then retry, never confirm). */
  groupIndex(id: string): number | undefined;
  /** Whether a trigger Kalshi hasn't confirmed yet is pending: from the start-up load, then each change. */
  triggerPending(): boolean;
  /**
   * Sets or clears the pending flag in memory at once (true also latches memory, synchronously), then saves it (the store also latches on
   * true). Resolves whether it was saved; if not, it is retried in the background, in either direction, until the file holds memory's value. Never rejects.
   */
  setTriggerPending(on: boolean): Promise<boolean>;
  /**
   * For step 8: adds or removes a group's ID (an add carries its exchange index, Kenning's decision 39), in memory at once and then in the file. Resolves whether it was saved; if not,
   * it is retried in the background until saved. Never rejects. An add is refused (false, nothing changes) for an invalid index, and for an ID already held on another index
   * (an ID never changes index).
   */
  addGroup(id: string, exchangeIndex: number): Promise<boolean>;
  removeGroup(id: string): Promise<boolean>;
  /** Called after anything that `isLatched`, `saving`, `groups` or `triggerPending` report may have changed (a background reload included). Returns the way to stop listening. A throwing listener harms nothing (log a fixed phrase). */
  onStatus(listener: () => void): () => void;
  /** At quit: stops the retries and the reloads; if a latch is held and the latch, the flag or a group change is not saved, the store's `latchSync(known)`. Never throws. */
  flushOnQuit(): void;
}

export const RETRY_FIRST_MS = 1000;
export const RETRY_MAX_MS = 30000;

export function createLatchHolder(o: {
  store: LatchStore;
  log: (line: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}): LatchHolder {
  const { store, log } = o;
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));

  let latched = true;
  const listeners = new Set<(latched: boolean) => void>();
  const statusListeners = new Set<() => void>();
  /** The live order groups' IDs and the pending flag, as main holds them. They start empty and false and come from the start-up load. */
  let groupIds: string[] = [];
  /** The exchange index of each held ID, kept beside `groupIds` through every change, retry and reload (an ID never changes index). */
  let groupIdx = new Map<string, number>();
  let pending = false;
  /** Bumped by each change to the flag, so the start-up load does not overwrite a change made while it was reading. */
  let pendingChanges = 0;
  /** The adds and removes made since the start, kept until a read of the file with no `unreadable` notice has merged them. */
  let tracking = true;
  const added = new Set<string>();
  const removed = new Set<string>();
  /** The group changes whose last save failed, kept until saved and sent again by the retry; a later call for the same ID cancels an earlier one. */
  const unsavedAdds = new Set<string>();
  const unsavedRemoves = new Set<string>();
  /** The latest call for each ID that is still in flight, so an older call that settles late does not decide. */
  const groupCalls = new Map<string, number>();
  let groupCallId = 0;
  /** Bumped by every `latch()`: a re-arm or a load that began before it must not clear memory. */
  let epoch = 0;
  /** The save numbers: `issued` is the last latch save (or the last retry's claim), `savedUpTo` the highest one a save has covered. */
  let issued = 0;
  let savedUpTo = 0;
  /** The flag's: `flagSaved` is the last value the store saved (or the file read), `flagSavedId` the highest flag save that did it. */
  let flagSaved = false;
  let flagIssued = 0;
  let flagSavedId = 0;
  let loaded = false;
  let quitting = false;
  // The background retry: one loop at a time, told apart by `loopId` so a stale timer or attempt can't revive a stopped one.
  let retrying = false;
  let loopId = 0;
  let delay = RETRY_FIRST_MS;
  let timer: unknown;
  let hasTimer = false;
  let attempt: Promise<void> | undefined;
  // The background reload of an unreadable start-up read, likewise.
  let reloadId = 0;
  let reloadDelay = RETRY_FIRST_MS;
  let reloadTimer: unknown;
  let hasReloadTimer = false;

  /** Tells the status listeners that something they can read may have changed; a listener that throws harms nothing. */
  const notify = (): void => {
    for (const listener of [...statusListeners]) {
      try {
        listener();
      } catch {
        log('a status listener failed');
      }
    }
  };

  /** Sets the value and tells the listeners if it changed; a listener that throws harms nothing. */
  const set = (value: boolean): void => {
    if (latched === value) return;
    latched = value;
    for (const listener of [...listeners]) {
      try {
        listener(value);
      } catch {
        log('a latch listener failed');
      }
    }
    notify();
  };

  const unsaved = (): boolean => savedUpTo < issued;
  const flagUnsaved = (): boolean => pending !== flagSaved;
  /** Whether anything in memory waits for its save. */
  const groupsUnsaved = (): boolean => unsavedAdds.size > 0 || unsavedRemoves.size > 0;
  const needsSave = (): boolean => (latched && unsaved()) || flagUnsaved() || groupsUnsaved();
  /** What the store's fallback marker carries. */
  const indexesOf = (ids: readonly string[]): Record<string, number> =>
    Object.fromEntries(ids.flatMap((g) => (groupIdx.has(g) ? [[g, groupIdx.get(g)!] as const] : [])));
  const known = (): { triggerPending: boolean; groups: string[]; groupIndexes: Record<string, number> } => ({
    triggerPending: pending,
    groups: [...groupIds],
    groupIndexes: indexesOf(groupIds),
  });
  const markFlagSaved = (id: number, on: boolean): void => {
    if (id > flagSavedId) {
      flagSavedId = id;
      flagSaved = on;
    }
  };

  /** One call to the store for a group; the unsaved sets follow the latest call for the ID. Rejects if the store did. */
  const sendGroup = async (add: boolean, id: string): Promise<void> => {
    const mine = ++groupCallId;
    groupCalls.set(id, mine);
    (add ? unsavedRemoves : unsavedAdds).delete(id);
    const own = add ? unsavedAdds : unsavedRemoves;
    try {
      const exchangeIndex = groupIdx.get(id);
      // an add with no known index is never sent (it stays unsaved)
      if (add && exchangeIndex === undefined) throw new Error('no exchange index');
      await (add ? store.addGroup(id, exchangeIndex!) : store.removeGroup(id));
    } catch (err) {
      if (groupCalls.get(id) === mine) {
        groupCalls.delete(id);
        own.add(id);
      }
      throw err;
    }
    if (groupCalls.get(id) === mine) {
      groupCalls.delete(id);
      own.delete(id);
    }
  };

  /** The retry's send of every unsaved add (or remove), each tried even if an earlier one failed (it stays unsaved); an ID cancelled meanwhile is skipped. */
  const resend = async (add: boolean): Promise<void> => {
    const set = add ? unsavedAdds : unsavedRemoves;
    for (const gid of [...set]) {
      if (!set.has(gid)) continue;
      try {
        await sendGroup(add, gid);
      } catch {
        // still unsaved: the loop goes on for it
      }
    }
  };

  /**
   * What a latch save's answer means. `removed`: the main file was removed and no marker could be written, so nothing on disk holds the pending
   * flag or the group IDs: the flag (if true) and every group are unsaved again. `file` and `marker` carry both. True for `removed`.
   */
  const latchAnswered = (route: unknown): boolean => {
    if (route !== 'removed') return false;
    if (pending) {
      flagSavedId = flagIssued;
      flagSaved = false;
    }
    for (const g of groupIds) {
      groupCalls.delete(g);
      unsavedRemoves.delete(g);
      unsavedAdds.add(g);
    }
    log('the latch file was removed with no marker written');
    return true;
  };

  const stopRetry = (): void => {
    retrying = false;
    loopId++;
    delay = RETRY_FIRST_MS;
    if (hasTimer) {
      hasTimer = false;
      try {
        clearTimer(timer);
      } catch {
        // a timer that can't be cleared is stale by its loop id
      }
    }
  };

  const stopReload = (): void => {
    reloadId++;
    reloadDelay = RETRY_FIRST_MS;
    if (hasReloadTimer) {
      hasReloadTimer = false;
      try {
        clearTimer(reloadTimer);
      } catch {
        // a timer that can't be cleared is stale by its id
      }
    }
  };

  const arm = (id: number): void => {
    const wait = delay;
    delay = Math.min(delay * 2, RETRY_MAX_MS);
    hasTimer = true;
    timer = setTimer(() => {
      if (id !== loopId) return;
      hasTimer = false;
      if (!retrying || !needsSave()) {
        stopRetry();
        return;
      }
      attempt = (async () => {
        try {
          if (latched && unsaved()) {
            const claim = issued;
            const route = await store.latch(known());
            savedUpTo = Math.max(savedUpTo, claim);
            latchAnswered(route);
          }
          if (flagUnsaved()) {
            const on = pending;
            const flagId = ++flagIssued;
            await store.setTriggerPending(on);
            markFlagSaved(flagId, on);
          }
          await resend(true);
          await resend(false);
        } catch {
          if (id === loopId && retrying && needsSave()) arm(id);
          else if (id === loopId) stopRetry();
          notify();
          return;
        }
        if (id === loopId) {
          // a save that began during this attempt may still be waiting: the loop goes on for it
          if (needsSave()) arm(id);
          else stopRetry();
        }
        if (!needsSave()) log('the latch is saved');
        notify();
      })().finally(() => {
        attempt = undefined;
      });
    }, wait);
  };

  const startRetry = (): void => {
    if (retrying) return; // a second `latch()` does not start a second loop
    retrying = true;
    arm(loopId);
  };

  /** One save of the latch as memory holds it; a failure starts the background retry. True once saved. */
  const saveLatch = async (): Promise<boolean> => {
    const id = ++issued;
    // `saving` is now true
    notify();
    let route: unknown;
    try {
      route = await store.latch(known());
    } catch {
      log('the latch could not be saved; trying again');
      if (needsSave()) startRetry();
      notify();
      return false;
    }
    savedUpTo = Math.max(savedUpTo, id);
    const removedFile = latchAnswered(route);
    if (!needsSave()) stopRetry();
    else if (removedFile) startRetry();
    notify();
    return true;
  };

  /** One save of the flag as memory holds it (true also latches the file, so it covers the latch's save too); a failure starts the retry. True once saved. */
  const saveFlag = async (): Promise<boolean> => {
    // told first: a listener that changes the flag meanwhile is then in the value sent, and its own save cannot be overwritten by this older one
    notify();
    const on = pending;
    const flagId = ++flagIssued;
    const id = on ? ++issued : 0;
    try {
      await store.setTriggerPending(on);
    } catch {
      log(on ? 'the latch could not be saved; trying again' : 'the latch file could not be changed');
      if (needsSave()) startRetry();
      notify();
      return false;
    }
    markFlagSaved(flagId, on);
    if (on) savedUpTo = Math.max(savedUpTo, id);
    if (!needsSave()) stopRetry();
    notify();
    return true;
  };

  /** One save of the groups, after memory changed. True once saved; never rejects. */
  const saveChange = async (add: boolean, id: string): Promise<boolean> => {
    try {
      await sendGroup(add, id);
    } catch {
      if (needsSave()) startRetry();
      log('the latch file could not be changed');
      return false;
    } finally {
      notify();
    }
    return true;
  };

  /** The file's groups, plus the adds and minus the removes made since the start. */
  const merged = (fromFile: unknown[]): string[] => {
    const out = [...new Set(fromFile.filter((g): g is string => typeof g === 'string' && g.length > 0))].filter((g) => !removed.has(g));
    for (const g of added) if (!out.includes(g)) out.push(g);
    return out;
  };

  /**
   * The index the file gives each ID it lists: the ID's own valid index in `groupIndexes` (the store always sets it, version 1 included), and an ID
   * with none, or a read with no map at all, is left undefined (never guessed).
   */
  const fileIndexes = (ids: unknown[], map: unknown): Map<string, number | undefined> => {
    const out = new Map<string, number | undefined>();
    for (const g of ids) {
      if (typeof g !== 'string' || g.length === 0) continue;
      let idx: unknown;
      if (typeof map === 'object' && map !== null && !Array.isArray(map) && Object.prototype.hasOwnProperty.call(map, g)) idx = (map as Record<string, unknown>)[g];
      out.set(g, isExchangeIndex(idx) ? idx : undefined);
    }
    return out;
  };

  /**
   * Applies a read to memory. The latch is never touched here. The flag: `file` takes the file's, `memory` keeps memory's (a change was made
   * while the read ran), `either` is true if either is.
   */
  const applyRead = (read: LatchRead, flag: 'file' | 'memory' | 'either'): void => {
    const fromStore = read as Partial<LatchRead> | null;
    if (Array.isArray(fromStore?.groups)) {
      const fromFile = fileIndexes(fromStore.groups, fromStore.groupIndexes);
      groupIds = merged(fromStore.groups);
      // an ID the file lists has the file's index (it is what the file holds); one added meanwhile keeps its own
      const next = new Map<string, number>();
      for (const g of groupIds) {
        const idx = fromFile.has(g) ? fromFile.get(g) : groupIdx.get(g);
        if (fromFile.get(g) !== undefined && groupIdx.has(g) && groupIdx.get(g) !== fromFile.get(g)) log('the saved latch holds an order group on another exchange index than memory; the file index is kept');
        if (idx !== undefined) next.set(g, idx);
      }
      groupIdx = next;
    }
    const fileFlag = fromStore?.triggerPending === true;
    if (flagSavedId === 0) flagSaved = fileFlag; // no flag save has finished: the file's value is what the file holds
    if (flag === 'file' || (flag === 'either' && fileFlag && !pending)) {
      pendingChanges++;
      pending = fileFlag;
    }
  };

  const armReload = (): void => {
    const id = reloadId;
    const wait = reloadDelay;
    reloadDelay = Math.min(reloadDelay * 2, RETRY_MAX_MS);
    hasReloadTimer = true;
    reloadTimer = setTimer(() => {
      hasReloadTimer = false;
      if (id !== reloadId) return;
      void (async () => {
        let read: LatchRead;
        try {
          read = await store.load();
        } catch {
          if (id === reloadId) armReload();
          return;
        }
        if (id !== reloadId) return;
        const reloadNotice = (read as { notice?: unknown } | null)?.notice;
        if (reloadNotice === 'unreadable') {
          armReload();
          return;
        }
        applyRead(read, 'either');
        tracking = false;
        added.clear();
        removed.clear();
        stopReload();
        log('the saved latch could now be read');
        notify();
      })();
    }, wait);
  };

  return {
    isLatched: () => latched,
    async loadAtStart() {
      if (loaded) return;
      loaded = true;
      const before = epoch;
      const pendingBefore = pendingChanges;
      let read: LatchRead;
      try {
        read = await store.load();
      } catch {
        log('the saved latch could not be loaded; starting latched');
        return;
      }
      // The groups and the flag are kept whatever the notice (the store's read already took the stricter of the file and a leftover); a
      // change made while the load was reading is merged in (the flag: wins).
      const notice = (read as { notice?: unknown } | null)?.notice;
      applyRead(read, pendingChanges === pendingBefore ? 'file' : 'memory');
      if (notice !== 'unreadable') {
        tracking = false;
        added.clear();
        removed.clear();
      }
      notify();
      if (notice === 'missing') log('no saved latch; starting latched until armed');
      else if (notice === 'unreadable') log('the saved latch could not be read; starting latched');
      else if (notice === 'damaged') log('the saved latch is damaged; starting latched');
      if (notice === 'unreadable' && !quitting) armReload();
      if (epoch !== before) {
        log('the latch was set during the load; it stays latched');
        return;
      }
      if (notice === undefined && (read as { latched?: unknown } | null)?.latched === false) set(false);
    },
    async latch() {
      epoch++;
      set(true);
      return saveLatch();
    },
    saving: needsSave,
    async rearm() {
      if (pending) throw new Error('a trigger is still pending');
      const before = epoch;
      stopRetry();
      if (attempt) await attempt;
      if (pending) {
        if (needsSave()) startRetry();
        throw new Error('a trigger is still pending');
      }
      try {
        await store.rearm();
      } catch (err) {
        log('the latch could not be saved; it stays latched');
        if (needsSave()) startRetry();
        throw err;
      }
      // the store's re-arm wrote the flag as false
      flagSavedId = flagIssued;
      flagSaved = false;
      if (pending || epoch !== before) {
        log(pending ? 'a trigger is pending after the re-arm; it stays latched' : 'the latch was set again during the re-arm; it stays latched');
        // That latch's own save may have gone before the re-arm's (a latch() while the re-arm waited for a retry in flight), leaving the
        // file "not latched" under a latched memory: save it again, after the re-arm's save, so a restart reads latched too.
        await saveLatch();
        if (flagUnsaved()) await saveFlag();
        throw new Error(pending ? 'a trigger is still pending' : 'the latch was set again during the re-arm');
      }
      savedUpTo = issued;
      pendingChanges++;
      pending = false;
      set(false);
      if (needsSave()) startRetry();
      notify();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    groups: () => [...groupIds],
    // An add is saved once its call settled without a failure: not in flight (`groupCalls`) and not waiting for the retry (`unsavedAdds`).
    savedGroups: () => groupIds.filter((g) => !groupCalls.has(g) && !unsavedAdds.has(g)),
    savedGroupIndexes: () => indexesOf(groupIds.filter((g) => !groupCalls.has(g) && !unsavedAdds.has(g))),
    groupIndex: (id) => (groupIds.includes(id) ? groupIdx.get(id) : undefined),
    triggerPending: () => pending,
    async setTriggerPending(on) {
      if (typeof on !== 'boolean') return false;
      pendingChanges++;
      pending = on;
      if (on) {
        // a re-arm in flight must not clear what this latches
        epoch++;
        set(true);
      }
      return saveFlag();
    },
    async addGroup(id, exchangeIndex) {
      if (typeof id !== 'string' || id.length === 0) return false;
      if (!isExchangeIndex(exchangeIndex)) return false;
      if (groupIds.includes(id) && groupIdx.get(id) !== exchangeIndex) {
        log('an order group was reported on another exchange index than the one held; refused');
        return false;
      }
      groupIdx.set(id, exchangeIndex);
      if (tracking) {
        removed.delete(id);
        added.add(id);
      }
      if (!groupIds.includes(id)) groupIds = [...groupIds, id];
      notify();
      return saveChange(true, id);
    },
    async removeGroup(id) {
      if (typeof id !== 'string' || id.length === 0) return false;
      if (tracking) {
        added.delete(id);
        removed.add(id);
      }
      if (groupIds.includes(id)) groupIds = groupIds.filter((g) => g !== id);
      groupIdx.delete(id);
      notify();
      return saveChange(false, id);
    },
    onStatus(listener) {
      statusListeners.add(listener);
      return () => void statusListeners.delete(listener);
    },
    flushOnQuit() {
      try {
        quitting = true;
        stopRetry();
        stopReload();
        if (!latched || !(unsaved() || flagUnsaved() || groupsUnsaved())) return;
        log(store.latchSync(known()) ? 'the latch was saved at quit' : 'the latch could not be saved at quit');
      } catch {
        log('the latch could not be saved at quit');
      }
    },
  };
}
