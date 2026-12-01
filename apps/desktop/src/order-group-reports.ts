import { isExchangeIndex } from './order-groups-file';

/**
 * What main does with the core's reports about its order group (GUARDED: the order group and the kill switch; step 8b-i, KaDesk's decision 30 point 2
 * and KaDesk's decision 32 point 2, with decision 43; docs/stopping.md).
 *
 * `order-group`: the core made an order group and tells main its ID and its exchange index (Kenning's decision 39: a whole number from 0 to 1000; a missing or invalid one is
 * logged and nothing is saved or answered, the core repeats its report). Main saves them in its order groups file first (the holder's `addGroup`) and only then
 * answers `order-group-saved`, from which the core lets orders carry it: an order never carries a group main could lose. The groups the report says it
 * `replaces` (a list of IDs, ones Kalshi has deleted) are dropped only after the new one was saved, never before, so main never holds neither; each
 * entry has its own `removeGroup`, so one failing does not stop the others. A `replaces` that is not a list is ignored, and an entry that is not of the
 * form of a group ID is skipped, each with one line per message (an entry equal to the new ID is never removed). When the save did
 * not happen (it resolved false or rejected, or the holder refused the add), nothing is sent: the core repeats its report every 30 s.
 *
 * `order-group-tripped`: a group Kalshi reports as triggered means orders are being cancelled: main runs a press's steps (`press('trip', why)`; decision 43,
 * 63a): the core's cancels, then main's resets of every group, and trading goes on. The core repeats the report while no press is under way. The report may carry
 * `why` (Kenning's decision 62): exactly 'while-closed' (the start-up check found fills, while improvedbroccoli was closed, that may have tripped a group) presses
 * with that reason; anything else is a live trip.
 *
 * `margin-group` (decision 40, the owner's 83a): the core made the app's margin order group for the perps entries. Main saves it in its order groups file,
 * marked as the margin group (the holder's `setMarginGroup`, one slot: it replaces the one held), and only once saved answers `margin-group-saved`, from which
 * the core lets the entries carry it. Not saved (false, a rejection, or no holder yet): nothing is sent, and the core repeats its report every 30 s. `replaces`
 * (the ID of the group the core found gone) needs nothing, since the slot holds one; one given that is not of a group ID's form is ignored with a line. A
 * report that replaces a saved margin group it doesn't name is saved too, with a line: the core may have lost a group its entries carried (a start with no
 * group handed over), and the old group's resting entries are then the start-up's to miss.
 *
 * The messages come from another process: an ID that is not of the form a group ID has is refused. Every log line is a fixed phrase, with no ID in it.
 * `onCoreMessage` never throws, and a throwing logger, send, press or holder harms nothing.
 */

/** A group ID as the core's order client and main's key service check one. */
export const GROUP_ID = /^[A-Za-z0-9_-]{1,200}$/;

export interface OrderGroupReportsOptions {
  /** Main's order groups holder (order-groups-holder.ts), looked up at each message (undefined until it is built). */
  holder: () =>
    | {
        addGroup(id: string, exchangeIndex: number): Promise<boolean>;
        removeGroup(id: string): Promise<boolean>;
        setMarginGroup(id: string): Promise<boolean>;
        /** The margin group held and saved (undefined: none). */
        savedMarginGroup(): string | undefined;
      }
    | undefined;
  send: (msg: { type: 'order-group-saved'; id: string } | { type: 'margin-group-saved'; id: string }) => void;
  press: (source: 'trip', why?: 'while-closed') => void;
  log: (line: string) => void;
}

export interface OrderGroupReports {
  onCoreMessage(
    msg:
      | { type: 'order-group'; id: unknown; exchangeIndex?: unknown; replaces?: unknown }
      | { type: 'order-group-tripped'; why?: unknown }
      | { type: 'margin-group'; id: unknown; replaces?: unknown },
  ): void;
}

export function createOrderGroupReports(o: OrderGroupReportsOptions): OrderGroupReports {
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a logger that throws harms nothing
    }
  };

  const isGroupId = (v: unknown): v is string => typeof v === 'string' && GROUP_ID.test(v);

  async function onGroup(msg: { id: unknown; exchangeIndex?: unknown; replaces?: unknown }): Promise<void> {
    if (!isGroupId(msg.id)) {
      log('an order group report with an unusable ID was refused');
      return;
    }
    const id = msg.id;
    const exchangeIndex = msg.exchangeIndex;
    if (!isExchangeIndex(exchangeIndex)) {
      log('an order group report with a missing or unusable exchange index was refused; the core repeats its report');
      return;
    }
    const replaces = msg.replaces;
    // The groups to drop once the new one is saved: the entries of the form that differ from the new ID, each once.
    const replacedIds = new Set<string>();
    if (replaces !== undefined) {
      if (Array.isArray(replaces)) {
        let skipped = false;
        for (const entry of replaces as unknown[]) {
          if (!isGroupId(entry)) skipped = true;
          else if (entry !== id) replacedIds.add(entry);
        }
        if (skipped) log('an order group report named a group to replace with an unusable ID; skipped');
      } else {
        log('an order group report named the groups to replace as something that is not a list; ignored');
      }
    }

    let holder: ReturnType<OrderGroupReportsOptions['holder']>;
    try {
      holder = o.holder();
    } catch {
      holder = undefined;
    }
    if (!holder) {
      log('an order group report came before the order groups holder was ready; not saved');
      return;
    }

    let saved: boolean;
    try {
      saved = (await holder.addGroup(id, exchangeIndex)) === true;
    } catch {
      log('an order group could not be saved; the core repeats its report');
      return;
    }
    if (!saved) {
      log('an order group is not saved (refused or failed); the core repeats its report');
      return;
    }

    try {
      o.send({ type: 'order-group-saved', id });
    } catch {
      log('the order group saved answer could not be sent; the core repeats its report');
    }

    // After the add was saved, never before: main never holds neither. The answer above does not wait for this.
    // Each removal on its own: one that fails or rejects does not stop the next.
    for (const replacedId of replacedIds) {
      try {
        const removed = await holder.removeGroup(replacedId);
        if (removed !== true) log('a replaced order group is not removed yet; the removal is retried');
      } catch {
        log('a replaced order group could not be removed');
      }
    }
  }

  async function onMarginGroup(msg: { id: unknown; replaces?: unknown }): Promise<void> {
    if (!isGroupId(msg.id)) {
      log('a margin group report with an unusable ID was refused');
      return;
    }
    const id = msg.id;
    // One slot: the save replaces the group held, so `replaces` asks nothing more of main.
    const replaces = msg.replaces;
    if (replaces !== undefined && !isGroupId(replaces)) log('a margin group report named the group it replaces with an unusable ID; ignored');

    let holder: ReturnType<OrderGroupReportsOptions['holder']>;
    try {
      holder = o.holder();
    } catch {
      holder = undefined;
    }
    if (!holder) {
      log('a margin group report came before the order groups holder was ready; not saved');
      return;
    }

    let heldSaved: unknown;
    try {
      heldSaved = holder.savedMarginGroup();
    } catch {
      heldSaved = undefined;
    }
    if (isGroupId(heldSaved) && heldSaved !== id && replaces !== heldSaved) {
      log('a margin group report replaces a saved margin group it does not name; the core may have lost a group its entries carried');
    }

    let saved: boolean;
    try {
      saved = (await holder.setMarginGroup(id)) === true;
    } catch {
      log('a margin group could not be saved; the core repeats its report');
      return;
    }
    if (!saved) {
      log('a margin group is not saved (refused, failed or replaced); the core repeats its report');
      return;
    }

    try {
      o.send({ type: 'margin-group-saved', id });
    } catch {
      log('the margin group saved answer could not be sent; the core repeats its report');
    }
  }

  function onTrip(why: unknown): void {
    const whileClosed = why === 'while-closed';
    log(whileClosed ? 'an order group may have tripped while improvedbroccoli was closed; pressing the kill switch (Kenning\'s decision 62)' : 'an order group tripped; pressing the kill switch (decision 43)');
    try {
      // A live trip is pressed exactly as before, with no second argument.
      if (whileClosed) o.press('trip', 'while-closed');
      else o.press('trip');
    } catch {
      log('the press for an order group that tripped threw');
    }
  }

  return {
    onCoreMessage(msg): void {
      try {
        if (msg.type === 'order-group') {
          onGroup(msg).catch(() => log('an order group report could not be handled'));
        } else if (msg.type === 'order-group-tripped') {
          onTrip(msg.why);
        } else if (msg.type === 'margin-group') {
          onMarginGroup(msg).catch(() => log('a margin group report could not be handled'));
        }
      } catch {
        log('an order group report could not be handled');
      }
    },
  };
}
