"""Mutation checks for main's in-memory latch holder, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers apps/desktop/src/latch-holder.ts (test: latch-holder.test.ts) and the lines of apps/desktop/src/main.ts that hand the holder's latch to the core, build its
store, flush it at quit and stop a start-up that a quit overtook (the same test file pins them by reading main.ts, since main.ts itself needs Electron). The rules are
docs/stopping.md, "The kill switch and the latch". What the entries aim at:
- it starts latched, and only a start-up load that says exactly `false` (with no notice) clears it, once, and not if a `latch()` came during the load;
- `latch()` sets memory before the save, so a failed save still leaves it latched; it says whether it saved, and a failed save is retried in the background (1 s,
  doubling to 30 s) until saved, a re-arm or quit;
- `rearm()` stops the retry and waits for one in flight, clears memory only after the save succeeded, and not if a `latch()` came during the re-arm; it refuses
  ('a trigger is still pending') while memory's flag is true, before the store, after a wait for a retry, and after the store's save (then it saves the latch and the flag again);
- `flushOnQuit()` stops the retries and the reloads and calls the store's synchronous latch, with `known`, only when a latch is held and the latch, the flag or a group change is not saved;
- listeners hear a change, and a throwing listener harms nothing;
- a failed flag save is never counted as saved: a good latch save does not clear it, the retry resends memory's flag (either way) until saved, `saving()` includes it,
  and every latch save passes `known` (memory's flag and a copy of its groups); a flag save tells the status listeners before it reads memory's flag, so a listener's own
  change is not overwritten by the older save;
- a group change whose save failed is kept (a later call for the same ID cancels an earlier one, and a call that settles late after a newer one does not decide), `saving()`
  includes it, the retry sends each one (every ID tried, one cancelled meanwhile skipped), a re-arm that works keeps it retried, and the quit flush saves with `known` for it;
- a latch save that answers `removed` (the file removed, no marker written) leaves the flag (if true) and every group unsaved, for the retry (its own latch save included) and
  the quit flush; `file` and `marker` leave things as they are;
- an unreadable start-up read is read again in the background (1 s, doubling to 30 s), then its groups (the file's, plus the adds, minus the removes made meanwhile) and
  its flag (either's true) are merged in; the latch never changes by it; a quit stops it;
- the groups and the trigger-pending flag: the start-up load merges a change made while it reads (a flag change wins), `groups()` is a copy,
  `savedGroups()` is `groups()` minus the adds not saved yet (in flight in `groupCalls`, or failed and in `unsavedAdds`) as a copy, in order,
  `addGroup`/`removeGroup` change memory at once and then the file and say whether it was saved, `setTriggerPending(true)` latches memory and moves the counter
  (so a re-arm in flight rejects), `setTriggerPending(false)` never touches the latch, and a re-arm leaves the flag false;
- `onStatus` fires after every change of the latch, of `saving` (a save that starts, finishes or fails, the retry's too), of the groups and of the flag, and a
  throwing status listener harms nothing;
- main's `init` takes `latched` from the holder at every fork (its `groups: latchHolder?.savedGroups() ?? []` is covered by mutate-order-group-reports.py), the latch is sent again after the core's `ready`, the store uses the node io that flushes, `flushOnQuit`
  is on the quit path, and a quit that began during the load stops the start-up.

Not entries (equivalent mutations no test can tell apart): the re-arm's `pending = false` at its end (it has refused while the flag is true and nothing awaits between, so the value is
already false); a reload that ends leaving `tracking` on and `added`/`removed` uncleared (nothing merges after the one reload, so they only grow); the success-side check of
`groupCalls` before `own.delete(id)` (an older call that succeeds late leaves the file holding what memory holds, or deletes a record that its newer call had cancelled); `savedGroups()`'s
`unsavedAdds`/`groupCalls` checks applied to a group no longer in `groupIds` (it only filters `groupIds`, so a removed group is never in the result either way).

Cut to the money path by Kenning's decision 22: 9 entries, one per rule that guards money.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
H = 'apps/desktop/src/latch-holder.ts'
T = 'apps/desktop/src/latch-holder.test.ts'

GROUPS = {
    'start': 'it starts latched, and only a clean load that says exactly false clears it, once',
    'latch': 'latch() sets memory before the save, and says whether it saved',
    'retry': 'an unsaved latch is retried in the background, with a capped backoff',
    'rearm': 'rearm() clears memory only after a good save, and not after a latch() during it',
    'quit': 'flushOnQuit stops the retries and saves synchronously only a held, unsaved latch',
}

M = [
 # ---- start latched
 ('start: it starts unlatched', H, "let latched = true;", "let latched = false;", [T]),
 ('start: a notice does not keep it latched', H, "if (notice === undefined && (read as", "if ((read as", [T]),
 ('start: a failed load clears the latch', H, "        log('the saved latch could not be loaded; starting latched');" + NL + "        return;", "        log('the saved latch could not be loaded; starting latched');" + NL + "        set(false);" + NL + "        return;", [T]),
 # ---- latch()
 ('latch: the save comes before memory', H, "      set(true);" + NL + "      return saveLatch();", "      const saved = await saveLatch();" + NL + "      set(true);" + NL + "      return saved;", [T]),
 ('latch: memory is set only if the save worked', H, "      set(true);" + NL + "      return saveLatch();", "      const saved = await saveLatch();" + NL + "      if (saved) set(true);" + NL + "      return saved;", [T]),
 # ---- the background retry
 ('retry: a failed latch save is not retried', H, "      log('the latch could not be saved; trying again');" + NL + "      if (needsSave()) startRetry();", "      log('the latch could not be saved; trying again');", [T]),
 # ---- rearm()
 ('rearm: a failed save still clears memory', H, "        if (needsSave()) startRetry();" + NL + "        throw err;", "        set(false);" + NL + "        throw err;", [T]),
 ('rearm: no counter check', H, "      if (pending || epoch !== before) {", "      if (pending) {", [T]),
 # ---- flushOnQuit
 ('quit: the flush ignores an unsaved latch', H, "        if (!latched || !(unsaved() || flagUnsaved() || groupsUnsaved())) return;", "        if (!latched || !(flagUnsaved() || groupsUnsaved())) return;", [T]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
