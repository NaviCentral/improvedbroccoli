"""Mutation checks for main's kill-switch latch store, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers apps/desktop/src/latch.ts (test: latch.test.ts). The rules are docs/stopping.md, "The kill switch and the latch", and KaDesk's decisions 15 and 21. (`init`'s `latched` comes
from latch-holder.ts, which mutate-latch-holder.py covers.) What matters most, and what the entries aim at:
- fail closed: a file that is missing, can't be read, or isn't a saved latch reads as LATCHED, with the right notice, and never as not latched (KaDesk's decision 21: a missing file means latched);
- the file's shape is checked: the version, the two flags being booleans, no pending trigger without the latch, the group IDs being distinct non-empty strings (and not too many), and no extra fields;
- a file that can't be read for now is read again a few times, and no change but latch() writes over it;
- the write is atomic: a temporary file, then a rename over the old one; the write, the rename and the removal are tried again on EPERM, EBUSY and EACCES only;
- a leftover temporary file is read with the file, and the stricter of the two wins; one that doesn't parse reads latched;
- a leftover temporary file that can't be read makes the whole read unreadable, whatever the main file is, so every change refuses;
- latch() can't be defeated by a locked file: if the normal change fails for any reason (or an operation is stuck) it writes a marker, `<file>.latched`, else `<file>.latched2`
  (the main file and any leftover untouched), and only if neither name can take it does it remove the main file (a missing file reads latched); only latch() does either;
- a name that doesn't exist takes the marker; one that exists and parses is written over with the union of both (latched, pending ORed, groups unioned); one that can't be read or
  doesn't parse is left alone and the next name is tried (latchSync does the same with readFileSync);
- latch(known) answers its route ('file', 'marker' or 'removed'), and on the normal path adds known's flag (ORed) and groups (unioned) to the file's; known is cleaned one part at a time
  (a bad group ID drops only itself, never the flag);
- the markers hold what the caller knew, are read with the file (always latched, pending ORed, groups unioned; damaged or unreadable reads latched with the notice), and every one a change's
  read saw is removed after its rename succeeded, with retries: a failed removal is ignored by a latched change and rejects the re-arm;
- an operation that timed out and hasn't settled is counted; while the count is above zero every change (the re-arm included) is refused without touching a file, and latch() goes
  straight to the marker; the count drops when the operation settles, either way;
- a failed change removes its stale temporary file (with retries, and never the marker), but only when both the state read and the state written are unlatched, and never in latch();
- latchSync() (the last attempt at quit): the marker, else removing the file; true if either worked; never throws; a change in flight can't undo its marker;
- every async file operation is cut off after the time limit with the code ETIMEDOUT, which is never tried again (a read that times out is unreadable), so a hung operation can't jam the queue;
- only rearm() writes "not latched", and it refuses while a trigger is pending; latch(), the pending flag and the group calls keep a set latch set;
- the groups are added once and removed, and the rest of the file is kept;
- changes run one at a time (a slow write shows it);
- each environment (and a simulated run) has its own file, and `synthetic` must be given.

Not entries (equivalent mutations no test can tell apart): rearm() keeping `c.triggerPending` instead of writing false (it has refused while a trigger is pending, so the value is
always false); running the cleanup in latch() with the state test alone (latch's state is always latched, so only the flag in latch() and the state test together make an entry); dropping the `Array.isArray(value)` tests on a whole state or file (a list has no `latched` or `version`, so it is
refused either way); letting a failed change stop the ones after it (`queue = run`: the next change runs after a failed one anyway, because the queue passes the same task for
both outcomes); dropping the `kept.has(id)` test in `cleanKnown` (`kept` is a Map, and `kept.set(id, index)` for an ID already held would only overwrite its index with the same one, since `given` has one index per ID, so the result and the size count are the same either way).

Cut to the money path by Kenning's decision 22: 13 entries, one per rule that guards money, and 1 for Kenning's decision 39 (an ID never changes index: the first source's index wins in `mergeHeld`, so a trigger is never sent to another exchange index's shard).
Not covered, to stay within the budget of 300 (their tests, latch.test.ts's `parseLatch` cases, exist): a version-2 map missing an ID reads damaged, and a version-1 file reads every ID on index 0. Both fail on the shape of a file this build wrote itself, not on a decision about money.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
L = 'apps/desktop/src/latch.ts'
LT = 'apps/desktop/src/latch.test.ts'

GROUPS = {
    'closed': 'a file that can not be used reads as latched, never as not latched, with the right notice',
    'shape': 'the saved shape is checked',
    'missing': 'a missing file reads latched, with the notice missing',
    'unreadable': 'a file that can not be read is never written over by a change',
    'leftover': 'a leftover temporary file is read with the file, and the stricter wins',
    'removal': 'if the latch can not be saved, the marker is written, and only then the file is removed',
    'marker': 'the marker files: their content, their merge into a read, their removal after a change, and their refusal rules',
    'writers': 'only rearm() writes not latched, and not while a trigger is pending; the other calls keep what they should',
    'index': 'an ID never changes index: the first source holding it gives its index',
    'pending': 'the trigger-pending flag is saved with the rest, and setting it sets the latch',
}

LATCH = "await apply((c) => ({ latched: true, triggerPending: c.triggerPending || kept.triggerPending, ...mergeHeld(c, kept) }), false);"
PENDING = "if (c.triggerPending) throw new Error('a trigger is still pending');"
MERGE = "const groupIndexes = Object.fromEntries(groups.map((id) => [id, Object.hasOwn(first.groupIndexes, id) ? first.groupIndexes[id]! : second.groupIndexes[id]!]));"
MARK_WRITE = "await retrying(() => fs.writeFile(name, markerText(state)));"
RET = "return typeof latched === 'boolean' && typeof triggerPending === 'boolean' && (latched || !triggerPending) && validGroups(groups);"
LEFTBAD = "} else {" + NL + "        state = { ...state, latched: true };"
LEFTERR = "      state = { ...state, latched: true };" + NL + "      notice = 'unreadable';"
ERRMAIN = "} else if (main.kind === 'error') {" + NL + "      notice = 'unreadable';"

M = [
 # ---- fail closed
 ('closed: a file that can not be read reads as not latched', L, ERRMAIN, "} else if (main.kind === 'error') {" + NL + "      state = { latched: false, triggerPending: false, groups: [] };" + NL + "      notice = 'unreadable';", [LT]),
 ('closed: a damaged file reads as not latched', L, "let state: LatchState = closedState();", "let state: LatchState = { latched: false, triggerPending: false, groups: [] };", [LT]),
 # ---- a missing file (KaDesk's decision 21)
 ('missing: a missing file reads as not latched', L, "      notice = 'missing';", "      state = { latched: false, triggerPending: false, groups: [] };" + NL + "      notice = 'missing';", [LT]),
 # ---- the shape of the file
 ('shape: the latch flag need not be a boolean', L, RET, RET.replace("typeof latched === 'boolean' && ", ""), [LT]),
 # ---- a file that can not be read is never written over
 ('unreadable: a change to a file that can not be read goes ahead and writes', L, "if (current.notice === 'unreadable') throw new Error('the latch file can not be read');" + NL, "", [LT]),
 # ---- a leftover temporary file
 ('leftover: the leftover\'s latch is not taken', L, "latched: state.latched || parsed.latched,", "latched: state.latched,", [LT]),
 ('leftover: one that does not parse is ignored', L, LEFTBAD, LEFTBAD.replace("latched: true", "latched: state.latched"), [LT]),
 ('leftover: one that can not be read is ignored', L, LEFTERR, LEFTERR.replace("latched: true", "latched: state.latched"), [LT]),
 # ---- the removal fallback
 ('removal: no marker is written', L, MARK_WRITE, "throw new Error('no marker');", [LT]),
 # ---- who may write what
 ('writers: latch() writes not latched', L, LATCH, LATCH.replace("latched: true,", "latched: false,"), [LT]),
 ('writers: rearm() goes ahead while a trigger is pending', L, PENDING + NL, "", [LT]),
 # ---- the trigger-pending flag
 ('pending: clearing the flag clears the latch', L, "latched: on || c.latched,", "latched: on,", [LT]),
 # ---- the marker files (`<file>.latched`, `<file>.latched2`)
 # ---- an ID never changes index (Kenning's decisions 6 and 39: a trigger names the index the group lives on)
 ('index: the later source gives the index in a union', L, MERGE, "const groupIndexes = Object.fromEntries(groups.map((id) => [id, Object.hasOwn(second.groupIndexes, id) ? second.groupIndexes[id]! : first.groupIndexes[id]!]));", [LT]),
 ('marker: it is not read with the file', L, "const mark = await find(name);", "const mark: Found = { kind: 'missing' };", [LT]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
