"""Mutation checks for main's in-memory order groups holder, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers apps/desktop/src/order-groups-holder.ts (test: order-groups-holder.test.ts), the latch holder's group half since decision 43 (64a; docs/latch-removal.md,
"5c-2 as designed"): the IDs of improvedbroccoli's live order groups, each with its exchange index, which a press of the kill switch triggers and resets and every
start resets. A group main doesn't hold is neither triggered at a press nor reset at a start. The rules are the file's header and docs/stopping.md, "The kill switch".
Its file store, order-groups-file.ts, is mutate-order-groups-file.py's. What the entries aim at:
- the start-up load keeps the file's groups (with the adds and minus the removes made while it reads);
- an add not saved yet (in flight, or failed and waiting for the retry) is never in `savedGroups()` (nor `savedGroupIndexes()`): a core is never handed a group the
  file may not hold;
- a later call for the same ID cancels an earlier one: the earlier one's unsaved change is dropped at once, and its answer, whenever it comes, decides nothing;
- a change whose save failed is sent again in the background (1 s, doubling to 30 s) until saved;
- an ID never changes index: an add of a held ID on another index is refused, with nothing changed and nothing sent;
- an `unreadable` start-up read is read again in the background until a read isn't, and the changes made meanwhile are kept for the merge;
- after `stop()` nothing is retried or read again: a failed save starts no retry, the background reload ends, and a start-up load that ends after it arms none.
main.ts's `groups: groupsHolder?.savedGroups() ?? []` in `init` (the core is handed only the saved groups) is an entry in mutate-order-group-reports.py, whose test
pins it.

Not entries, on purpose (lean, KaDesk's decision 44: decisions, limits and fail-closed branches only): the waits' doubling and cap, the onStatus calls and the
listeners' guards, the fixed log phrases (no group ID), the guards around a store, a logger or a timer that throws, the file's index winning over memory's at a
reload, and an add with no known index never sent (the real store refuses it too: `isExchangeIndex`).

Cut to the money path by Kenning's decision 22: 12 entries, one or two per rule that guards money. Before decision 43 the script was mutate-latch-holder.py, for the
latch holder (latch-holder.ts), whose latch, re-arm, quit flush and trigger-pending flag went with the latch.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
H = 'apps/desktop/src/order-groups-holder.ts'
T = 'apps/desktop/src/order-groups-holder.test.ts'
MGK = 'apps/desktop/src/margin-group-known.ts'
MGKT = 'apps/desktop/src/margin-group-known.test.ts'

GROUPS = {
    'known': "the margin group counts as known only once main has read its file (96a)",
    'follow': "a core whose init said unknown is told once, when known and settled, and no other core (96a)",
    'margin': 'the margin group is handed to a core only once saved',
    'load': "the start-up load keeps the file's groups",
    'saved': 'an add not saved yet (in flight, or failed) is never in savedGroups',
    'cancel': 'a later call for the same ID cancels an earlier one, whose answer decides nothing',
    'retry': 'a change whose save failed is sent again in the background until saved',
    'index': 'an ID never changes index: an add on another index is refused',
    'reload': 'an unreadable start-up read is read again, the changes made meanwhile kept for the merge',
    'stop': 'after stop() nothing is retried or read again',
}

M = [
 # ---- the start-up load
 ("load: the file's groups are not kept", H, "      const applied = applyRead(read);", "      const applied = true;", [T]),
 # ---- savedGroups: only the saved adds
 ('saved: a failed add is in savedGroups', H, "!groupCalls.has(g) && !unsavedAdds.has(g);", "!groupCalls.has(g);", [T]),
 ('saved: an add in flight is in savedGroups', H, "!groupCalls.has(g) && !unsavedAdds.has(g);", "!unsavedAdds.has(g);", [T]),
 # ---- a later call for the same ID cancels an earlier one
 ('cancel: a remove leaves an earlier unsaved add to be sent again', H, "    (add ? unsavedRemoves : unsavedAdds).delete(id);" + NL, "", [T]),
 ('cancel: an older call that settles late decides', H, "    if (groupCalls.get(id) === mine) {", "    if (true) {", [T]),
 # ---- the background retry
 ('retry: a failed save is not retried', H, "      log('order groups: a change could not be saved; trying again');" + NL + "      if (needsSave()) startRetry();",
  "      log('order groups: a change could not be saved; trying again');", [T]),
 # ---- an ID never changes index
 ('index: an add on another index moves the held ID to it', H,
  "      if (groupIds.includes(id) && groupIdx.get(id) !== exchangeIndex) {" + NL
  + "        log('order groups: an order group was reported on another exchange index than the one held; refused');" + NL
  + "        return false;" + NL + "      }" + NL, "", [T]),
 # ---- an unreadable start-up read
 ('reload: an unreadable start is not read again', H, "      if (notice === 'unreadable' && !stopped) armReload();", "      void 0;", [T]),
 ('reload: the changes made during an unreadable start are not kept for the merge', H, "      if (notice !== 'unreadable') {" + NL + "        endTracking();", "      {" + NL + "        endTracking();", [T]),
 # ---- stop()
 ('stop: a failed save after stop starts a retry', H, "    if (retrying || stopped) return;", "    if (retrying) return;", [T]),
 ('stop: the reload goes on after stop', H, "      stopRetry();" + NL + "      stopReload();", "      stopRetry();", [T]),
 ('stop: a start-up load that ends after stop arms a reload', H, "      if (notice === 'unreadable' && !stopped) armReload();", "      if (notice === 'unreadable') armReload();", [T]),
 # ---- the margin group (the owner's 83a): handed to a core only once saved
 ('margin: a repeat of the saved margin group is written again, hiding it from init meanwhile', H, "      if (id === marginId && marginCall === undefined && !marginUnsaved) return true;" + NL, "", [T]),
 ('margin: an unsaved margin group is handed to a core', H, "    savedMarginGroup: () => (marginId !== undefined && marginCall === undefined && !marginUnsaved ? marginId : undefined),", "    savedMarginGroup: () => marginId,", [T]),
 # ---- the margin group known (the owner's 96a): main says what it holds only once it has read its file
 ('known: a start-up read that was unreadable counts as known', H, "      if (notice !== 'unreadable') {" + NL + "        endTracking();" + NL + "        if (applied) marginKnown = true;", "      if (applied) marginKnown = true;" + NL + "      if (notice !== 'unreadable') {" + NL + "        endTracking();", [T]),
 ('known: a start-up read with no list of groups counts as known', H, "        if (applied) marginKnown = true;", "        marginKnown = true;", [T]),
 ('known: a reload that read the file leaves it unknown', H, "        if (applyRead(read)) marginKnown = true;", "        applyRead(read);", [T]),
 ('known: it is always known', H, "    marginGroupKnown: () => marginKnown,", "    marginGroupKnown: () => true,", [T]),
 ('follow: a holder that says anything but true counts as known', MGK, "      return o.holder()?.marginGroupKnown() === true;", "      return o.holder()?.marginGroupKnown() !== false;", [MGKT]),
 ('follow: a fork while a set is in flight counts as known', MGK, "    knownNow: () => known() && settled(),", "    knownNow: () => known(),", [MGKT]),
 ('follow: a core whose init said unknown is never told', MGK, "      hasWaiting = isKnown !== true;", "      hasWaiting = false;", [MGKT]),
 ('follow: another core is told', MGK, "      if (current !== waiting) {", "      if (false) {", [MGKT]),
 ('follow: the core is told while a set is in flight', MGK, "      if (held !== saved || (saved !== undefined && typeof saved !== 'string')) return;" + NL, "", [MGKT]),
 ('follow: the core is told more than once', MGK, "      hasWaiting = false;" + NL + "      waiting = undefined;" + NL + "      const m: MarginGroupKnownMessage", "      const m: MarginGroupKnownMessage", [MGKT]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
