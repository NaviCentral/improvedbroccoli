import { isExchangeIndex, isGroupId } from './order-groups-file';
import type { OrderGroupsRead, OrderGroupsStore } from './order-groups-file';

/**
 * Main's order groups, in memory (decision 43, 64a): the IDs of improvedbroccoli's live order groups on Kalshi, each with its exchange
 * index (Kenning's decision 39), from the start-up load of their file (order-groups-file.ts), then each add and remove. What `init`
 * hands a core comes from here, read at every fork.
 *
 * Why they are kept, though the latch is gone (64a): a press of the kill switch triggers every group main holds and then resets each,
 * and every start resets them all, so a press cut short by a quit never leaves a group triggered. A group main didn't hold would be
 * neither triggered at a press nor reset at a start, and one left triggered refuses every order placed in it. There is no latch here
 * and no "trigger pending" flag: a press lives in memory only (kill-switch.ts), and nothing of it is saved.
 *
 * A change is made in memory at once, then saved. A change whose save failed is kept and sent again in the background (1 s, doubling to
 * 30 s) until it is saved, a later call for the same ID replaces it, or `stop`, so the file comes back in step with memory. A later call
 * for the same ID cancels an earlier one still in flight: the earlier one's answer, whenever it comes, decides nothing. An add not saved
 * yet is never in `savedGroups`: a core is never handed a group the file may not hold. An ID never changes index.
 *
 * The margin order group (decision 40, the owner's 83a) is kept the same way, in one slot: loaded at start with the groups, set in memory
 * at once, then saved, a failed save retried in the background with the group changes; a later set replaces an earlier one, whose answer
 * then decides nothing. `savedMarginGroup` is what `init` hands a core: the slot's group only once saved, as `savedGroups`. Until a read of
 * the file is applied, `marginGroupKnown` is false and `init` says the margin group is unknown (the owner's 96a), so the core makes none.
 */
export interface OrderGroupsHolder {
  /**
   * One-shot: a second call does nothing. The groups: the file's, plus the adds and minus the removes made meanwhile. An `unreadable`
   * read is read again in the background (1 s, doubling to 30 s) until a read isn't, and merged in then. Never rejects.
   */
  loadAtStart(): Promise<void>;
  /** The IDs held, oldest first, as a copy. Empty until the load or an add. */
  groups(): string[];
  /**
   * `groups()` minus every group whose add isn't saved yet (in flight, or failed and waiting for the background retry), in the same order, as
   * a copy: what `init` hands a core. A group the file held at load, or an add that resolved true or that the retry saved, is in it.
   */
  savedGroups(): string[];
  /** The exchange index of each `savedGroups()` ID: what `init` hands a core beside the IDs. An ID whose index isn't known is left out. */
  savedGroupIndexes(): Record<string, number>;
  /** The index held for an ID; undefined when the ID isn't held, or its index isn't known (the calls then retry, never confirm). */
  groupIndex(id: string): number | undefined;
  /**
   * Adds a group, in memory at once, then in the file. Resolves whether it was saved; if not, it is retried in the background until saved.
   * Never rejects. Refused (false, nothing changes) for an ID that isn't a non-empty string, an invalid index, or an ID held on another index.
   */
  addGroup(id: string, exchangeIndex: number): Promise<boolean>;
  /** Removes a group, likewise: memory at once, then the file; resolves whether it was saved; retried until saved. Never rejects. */
  removeGroup(id: string): Promise<boolean>;
  /** The margin group held in memory (decision 40, 83a): the file's from the start-up load, or the last one set; undefined for none. */
  marginGroup(): string | undefined;
  /**
   * `marginGroup()` once it is saved: undefined while its set is in flight or failed and waiting for the background retry. What `init`
   * hands a core. The file's margin group at load is saved.
   */
  savedMarginGroup(): string | undefined;
  /**
   * Sets the margin group, in memory at once, then in the file, replacing the one held. Resolves true only when this call saved it and no
   * later set came meanwhile (a later one decides); if the save failed it is retried in the background until saved. Never rejects.
   * Refused (false, nothing changes) for an ID not of a group ID's form.
   */
  setMarginGroup(id: string): Promise<boolean>;
  /**
   * Whether main has read its order groups file, so which margin group it holds is known (the owner's 96a): false from the start until
   * `loadAtStart` has read the file, and while that read was `unreadable` until the background reload reads it. A `missing` or `damaged`
   * read counts as read (what main holds is then known: none). A load that throws, or a read with no list of groups, leaves it false (fail
   * closed). Once true it stays true. The status listeners are told when it turns true.
   */
  marginGroupKnown(): boolean;
  /**
   * Called after any change of the groups or of which are saved (each change at once, each save as it settles, the load, a background
   * reload, a retry). Returns the way to stop listening. A listener that throws harms nothing (a fixed phrase is logged).
   */
  onStatus(listener: () => void): () => void;
  /** At quit: stops the background reload and any retry, and no later failed save starts one. Never throws. */
  stop(): void;
}

const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 30000;

export function createOrderGroupsHolder(o: {
  store: OrderGroupsStore;
  log: (line: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}): OrderGroupsHolder {
  const { store } = o;
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  /** A logger that throws changes nothing. Every line is a fixed phrase: never a group ID. */
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // nothing to do
    }
  };

  const statusListeners = new Set<() => void>();
  /** The groups' IDs, oldest first, as main holds them. They start empty and come from the start-up load. */
  let groupIds: string[] = [];
  /** The exchange index of each held ID, kept beside `groupIds` through every change, retry and reload (an ID never changes index). */
  let groupIdx = new Map<string, number>();
  /** The adds and removes made since the start, kept until a read of the file with no `unreadable` notice has merged them. */
  let tracking = true;
  const added = new Set<string>();
  const removed = new Set<string>();
  /** The changes whose last save failed, kept until saved and sent again by the retry; a later call for the same ID cancels an earlier one. */
  const unsavedAdds = new Set<string>();
  const unsavedRemoves = new Set<string>();
  /** The latest call for each ID that is still in flight, so an older call that settles late does not decide. */
  const groupCalls = new Map<string, number>();
  let groupCallId = 0;
  /** The margin group's one slot: the ID held (undefined: none). */
  let marginId: string | undefined;
  /** Whether a set was made while the start-up load's changes are tracked: the file's margin group then doesn't replace it. */
  let marginSetMeanwhile = false;
  /** The latest set's call still in flight (undefined: none), and whether the latest settled one failed and waits for the retry. */
  let marginCall: number | undefined;
  let marginUnsaved = false;
  /** Whether a read of the file has been applied, so the margin group main holds is known (96a); set before the listeners are told. */
  let marginKnown = false;
  let loaded = false;
  let stopped = false;
  // The background retry: one loop at a time, told apart by `loopId` so a stale timer or attempt can't revive a stopped one.
  let retrying = false;
  let loopId = 0;
  let delay = RETRY_FIRST_MS;
  let timer: unknown;
  let hasTimer = false;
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
        log('order groups: a status listener failed');
      }
    }
  };

  /** Whether a change waits for its save. */
  const needsSave = (): boolean => unsavedAdds.size > 0 || unsavedRemoves.size > 0 || marginUnsaved;
  /** An add is saved once its call settled with a save: not in flight (`groupCalls`) and not waiting for the retry (`unsavedAdds`). */
  const isSaved = (g: string): boolean => !groupCalls.has(g) && !unsavedAdds.has(g);
  const indexesOf = (ids: readonly string[]): Record<string, number> =>
    Object.fromEntries(ids.flatMap((g) => (groupIdx.has(g) ? [[g, groupIdx.get(g)!] as const] : [])));

  /** One call to the store for a group; the unsaved sets follow the latest call for the ID. Resolves whether this call saved. Never rejects. */
  const sendGroup = async (add: boolean, id: string): Promise<boolean> => {
    const mine = ++groupCallId;
    groupCalls.set(id, mine);
    (add ? unsavedRemoves : unsavedAdds).delete(id);
    const own = add ? unsavedAdds : unsavedRemoves;
    let saved = false;
    try {
      if (!add) saved = (await store.remove(id)) === true;
      else {
        const exchangeIndex = groupIdx.get(id);
        // an add with no known index is never sent (it stays unsaved)
        if (exchangeIndex !== undefined) saved = (await store.add(id, exchangeIndex)) === true;
      }
    } catch {
      // the store never rejects; one that did saved nothing
      saved = false;
    }
    if (groupCalls.get(id) === mine) {
      groupCalls.delete(id);
      if (saved) own.delete(id);
      else own.add(id);
    }
    return saved;
  };

  /** The retry's send of every unsaved add (or remove), each tried even if an earlier one failed (it stays unsaved); an ID cancelled meanwhile is skipped. */
  const resend = async (add: boolean): Promise<void> => {
    const pending = add ? unsavedAdds : unsavedRemoves;
    for (const gid of [...pending]) {
      if (!pending.has(gid)) continue;
      await sendGroup(add, gid);
    }
  };

  /**
   * One call to the store for the margin group held now. `saved` when this call saved it and is still the latest; `failed` when it is the
   * latest and didn't save (it then waits for the retry); `superseded` when a later call was made meanwhile, which decides. Never rejects.
   */
  const sendMargin = async (): Promise<'saved' | 'failed' | 'superseded'> => {
    const mine = ++groupCallId;
    marginCall = mine;
    const id = marginId;
    let saved = false;
    try {
      // the slot is never emptied, so an ID is always there once a set was made
      if (id !== undefined) saved = (await store.setMarginGroup(id)) === true;
    } catch {
      // the store never rejects; one that did saved nothing
      saved = false;
    }
    if (marginCall !== mine) return 'superseded';
    marginCall = undefined;
    marginUnsaved = !saved;
    return saved ? 'saved' : 'failed';
  };

  /** The retry's send of the margin group, when its last save failed and no set is in flight (that one decides). */
  const resendMargin = async (): Promise<void> => {
    if (marginUnsaved && marginCall === undefined) await sendMargin();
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
      void (async () => {
        await resend(true);
        await resend(false);
        await resendMargin();
        if (id === loopId) {
          // a save that failed during this attempt may still be waiting: the loop goes on for it
          if (needsSave()) arm(id);
          else stopRetry();
        }
        if (!needsSave()) log('order groups: saved');
        notify();
      })();
    }, wait);
  };

  const startRetry = (): void => {
    if (retrying || stopped) return; // one loop at a time, and none after `stop`
    retrying = true;
    arm(loopId);
  };

  /** One save of a change, after memory changed. True once saved; never rejects. */
  const saveChange = async (add: boolean, id: string): Promise<boolean> => {
    const saved = await sendGroup(add, id);
    if (!saved) {
      log('order groups: a change could not be saved; trying again');
      if (needsSave()) startRetry();
    }
    notify();
    return saved;
  };

  /** One save of the margin group, after memory changed. True once this call saved it; never rejects. */
  const saveMargin = async (): Promise<boolean> => {
    const outcome = await sendMargin();
    if (outcome === 'failed') {
      log('order groups: the margin group could not be saved; trying again');
      startRetry();
    }
    notify();
    return outcome === 'saved';
  };

  const endTracking = (): void => {
    tracking = false;
    added.clear();
    removed.clear();
    marginSetMeanwhile = false;
  };

  /** The file's groups, plus the adds and minus the removes made since the start. */
  const merged = (fromFile: unknown[]): string[] => {
    const out = [...new Set(fromFile.filter((g): g is string => typeof g === 'string' && g.length > 0))].filter((g) => !removed.has(g));
    for (const g of added) if (!out.includes(g)) out.push(g);
    return out;
  };

  /** The index the file gives each ID it lists: the ID's own valid index in `groupIndexes`; an ID with none, or a read with no map, is left undefined (never guessed). */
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
   * Applies a read to memory: the file's groups merged with the changes made meanwhile. A read with no list of groups changes nothing.
   * Returns whether it was applied.
   */
  const applyRead = (read: OrderGroupsRead): boolean => {
    const fromStore = read as Partial<OrderGroupsRead> | null | undefined;
    if (!Array.isArray(fromStore?.groups)) return false;
    const fromFile = fileIndexes(fromStore.groups, fromStore.groupIndexes);
    groupIds = merged(fromStore.groups);
    // an ID the file lists has the file's index (it is what the file holds); one added meanwhile keeps its own
    const next = new Map<string, number>();
    for (const g of groupIds) {
      const idx = fromFile.has(g) ? fromFile.get(g) : groupIdx.get(g);
      if (fromFile.get(g) !== undefined && groupIdx.has(g) && groupIdx.get(g) !== fromFile.get(g)) {
        log('order groups: the saved file holds an order group on another exchange index than memory; the file index is kept');
      }
      if (idx !== undefined) next.set(g, idx);
    }
    groupIdx = next;
    // The margin group: the file's (one not of a group ID's form is none), unless one was set meanwhile, which the file then lags.
    const fileMargin = isGroupId(fromStore.marginGroup) ? fromStore.marginGroup : undefined;
    if (!marginSetMeanwhile) marginId = fileMargin;
    else if (fileMargin !== undefined && fileMargin !== marginId) {
      log('order groups: the saved file holds another margin group than the one set since the start; the one set is kept');
    }
    return true;
  };

  const armReload = (): void => {
    const id = reloadId;
    const wait = reloadDelay;
    reloadDelay = Math.min(reloadDelay * 2, RETRY_MAX_MS);
    hasReloadTimer = true;
    reloadTimer = setTimer(() => {
      if (id !== reloadId) return;
      hasReloadTimer = false;
      void (async () => {
        let read: OrderGroupsRead;
        try {
          read = await store.load();
        } catch {
          if (id === reloadId) armReload();
          return;
        }
        if (id !== reloadId) return;
        if ((read as { notice?: unknown } | null | undefined)?.notice === 'unreadable') {
          armReload();
          return;
        }
        if (applyRead(read)) marginKnown = true;
        endTracking();
        stopReload();
        log('order groups: the saved file could now be read');
        notify();
      })();
    }, wait);
  };

  return {
    async loadAtStart() {
      if (loaded) return;
      loaded = true;
      let read: OrderGroupsRead;
      try {
        read = await store.load();
      } catch {
        log('order groups: the saved file could not be loaded');
        return;
      }
      // The groups are kept whatever the notice; a change made while the load was reading is merged in.
      const notice = (read as { notice?: unknown } | null | undefined)?.notice;
      const applied = applyRead(read);
      if (notice !== 'unreadable') {
        endTracking();
        if (applied) marginKnown = true; // read: what main holds is known, even with a `missing` or `damaged` notice
      }
      notify();
      if (notice === 'missing') log('order groups: no saved file; starting with none');
      else if (notice === 'unreadable') log('order groups: the saved file could not be read; reading it again in the background');
      else if (notice === 'damaged') log('order groups: the saved file is damaged');
      if (notice === 'unreadable' && !stopped) armReload();
    },
    groups: () => [...groupIds],
    savedGroups: () => groupIds.filter(isSaved),
    savedGroupIndexes: () => indexesOf(groupIds.filter(isSaved)),
    groupIndex: (id) => (groupIds.includes(id) ? groupIdx.get(id) : undefined),
    async addGroup(id, exchangeIndex) {
      if (typeof id !== 'string' || id.length === 0) return false;
      if (!isExchangeIndex(exchangeIndex)) return false;
      if (groupIds.includes(id) && groupIdx.get(id) !== exchangeIndex) {
        log('order groups: an order group was reported on another exchange index than the one held; refused');
        return false;
      }
      groupIdx.set(id, exchangeIndex);
      if (tracking) {
        removed.delete(id);
        added.add(id);
      }
      if (!groupIds.includes(id)) groupIds = [...groupIds, id];
      // the save starts first, marking the call in flight, so a listener told now never reads the add as saved
      const saving = saveChange(true, id);
      notify();
      return saving;
    },
    async removeGroup(id) {
      if (typeof id !== 'string' || id.length === 0) return false;
      if (tracking) {
        added.delete(id);
        removed.add(id);
      }
      if (groupIds.includes(id)) groupIds = groupIds.filter((g) => g !== id);
      groupIdx.delete(id);
      const saving = saveChange(false, id);
      notify();
      return saving;
    },
    marginGroup: () => marginId,
    savedMarginGroup: () => (marginId !== undefined && marginCall === undefined && !marginUnsaved ? marginId : undefined),
    async setMarginGroup(id) {
      if (!isGroupId(id)) return false;
      // The group held and saved, reported again (the core's repeat crossed main's answer): answered at once. A new write would hide it
      // from `savedMarginGroup` while it ran, and for good if it failed, so a core starting then would make another and replace it.
      if (id === marginId && marginCall === undefined && !marginUnsaved) return true;
      marginId = id;
      if (tracking) marginSetMeanwhile = true;
      // the save starts first, marking the call in flight, so a listener told now never reads the set as saved
      const saving = saveMargin();
      notify();
      return saving;
    },
    marginGroupKnown: () => marginKnown,
    onStatus(listener) {
      statusListeners.add(listener);
      return () => void statusListeners.delete(listener);
    },
    stop() {
      stopped = true;
      stopRetry();
      stopReload();
    },
  };
}
