"""Mutation checks for main's kill switch, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers apps/desktop/src/kill-switch.ts (test: kill-switch.test.ts), as step 5c-2 rebuilt it without the latch (decisions 41 and 43; docs/stopping.md, "The kill
switch"; docs/latch-removal.md, "5c-2 as designed"). A press is held in memory only: it tells the core `kill`, triggers every order group main holds until Kalshi
confirms each, waits for the core's sweep (`kill-swept` with its id), resets every group until Kalshi confirms each, and then tells the core `kill-over`. What the
entries aim at:
- the press: it tells the core `kill` with its id, and starts triggering the groups at once;
- the triggers: only 'confirmed' counts a group triggered (a 'retry' does not), and a round whose groups can't be read (`groups()` throwing) is not done;
- the resets wait for both the triggers (every one confirmed) and the core's sweep (`onSwept` with the press's id); `onSwept` takes only the id of the press under
  way, so an answer for an earlier press, or any other number, starts no reset;
- the end: `kill-over` is sent with the press's id, and the press is no longer under way (`stopping` false);
- a press during a press: the earlier press's late trigger and reset answers are dropped (the `pressOf(id) !== p` check after each round's calls), so they neither
  count for the new press nor end the earlier one (which would send its `kill-over` while the new press runs);
- a call's cut-off: `TRIGGER_CALL_TIMEOUT_MS` (10 s), and the cut-off settling a hung call as a retry and aborting its signal, so a call that never answers can't
  stall the press; `stop()` aborts every call in flight;
- `pressUnderWay()` gives the id of the press under way, so main sends `kill` to a core that starts during a press.

Not entries, on purpose (no test could see a difference, or the line is not lean):
- the lines' wording, the order of the listeners' calls, `emit`'s once-per-change test and the `waitingFor` and `cause` of `state()` (what the page shows);
- the defensive `catch` blocks around code that can't throw (the review found them unreachable): the rounds' outer `catch` in `triggerRound` and `resetRound`
  (`heldNow` never throws, `callGroup` never rejects, `log` and `emit` are guarded) and `abortCall`'s (`AbortController.abort()` does not throw); and the
  `clearTimer` catches in `clearPressTimer`, `callGroup`'s `finish` and `stop()`, which a test reaches but which guard no money (a timer that wasn't cleared
  finds its press ended or replaced, or its call settled);
- `p.resetting` and `pressOf(p.id) !== p` in `maybeReset`: it is called only right after its caller's own `pressOf` check, and at most twice per press, once by
  `triggerRound` and once by `onSwept` (whose `p.swept` turns a second answer away), so only the second call passes both flags;
- `{ once: true }` on the abort listener and `if (done) return;` in `callGroup`'s `finish`: an abort after the cut-off's `finish` only resolves a settled promise
  again and deletes a deleted controller;
- `finish('retry')` alone in the cut-off's callback: the `abortCall` after it fires the abort listener, which finishes the call as a retry just the same (the entry
  'cutoff: a hung call is never cut off' removes both);
- `stop()`'s clearing of the call timers (`callTimers`): `stop()` aborts every call, an abort settles it, and settling clears its own cut-off;
- `clearPressTimer(current)` at a press during a press: the earlier press's timer finds its press replaced (`pressOf`) and runs no round;
- the backoff (1 s doubling to 30 s; its constants are pinned by a test) and the reset rounds' own `groups()` check (`after !== undefined`): a reset round that
  can't read the groups ending the press is the safe way round, as a group not reset stays triggered and Kalshi refuses its orders.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.

Cut to the money path by Kenning's decision 22: 26 entries, one per rule that guards money. Step 5c-2 (decisions 41 and 43) rebuilt the kill switch without the latch,
the re-arm, the trigger flag and `resumeAtStart`, so the script was rewritten: 15 entries.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
K = 'apps/desktop/src/kill-switch.ts'
T = 'apps/desktop/src/kill-switch.test.ts'
KG = 'apps/desktop/src/kill-switch-groups.ts'
KGT = 'apps/desktop/src/kill-switch-groups.test.ts'
MAIN = 'apps/desktop/src/main.ts'
SRT = 'apps/desktop/src/order-group-start-reset.test.ts'

GROUPS = {
    'groups': "a press and the start reset call the event groups and, while main knows the perps subaccount (or the key service isn't built yet), the margin group once (decision 52's 142a)",
    'press': 'a press tells the core `kill` with its id and starts triggering the groups at once',
    'trigger': "only 'confirmed' counts a group triggered, and a round whose groups can't be read is not done",
    'reset': "the resets begin only once every trigger is confirmed and the core's sweep has answered",
    'swept': "only the id of the press under way counts as the core's sweep answer",
    'end': 'the end sends `kill-over` with the id and leaves no press under way',
    'again': "a press during a press drops the earlier press's late trigger and reset answers",
    'cutoff': 'each call is cut off at TRIGGER_CALL_TIMEOUT_MS as a retry, its signal aborted',
    'stop': 'stop() aborts every call in flight',
    'underway': 'pressUnderWay() gives the id of the press under way, for a core that starts during it',
}

TRIGGERED = "          if (results[i] === 'confirmed') {" + NL + "            p.triggered.add(g);"
MAYBE_RESET = "    if (!p.triggersDone || !p.swept || p.resetting || pressOf(p.id) !== p) return;"
CUTOFF = "        t = setTimer(() => {" + NL + "          finish('retry');" + NL + "          abortCall(controller);" + NL + "        }, TRIGGER_CALL_TIMEOUT_MS);"

M = [
 # ---- the press
 ('press: the core is not told `kill`', K, "    tell({ type: 'kill', id: p.id });" + NL, "", [T]),
 ('press: the groups are not triggered', K, "    void triggerRound(p.id);" + NL, "", [T]),

 # ---- the triggers
 ("trigger: a 'retry' counts as confirmed", K, TRIGGERED,
  "          if (results[i] === 'confirmed' || results[i] === 'retry') {" + NL + "            p.triggered.add(g);", [T]),
 ("trigger: a round whose groups can't be read is done", K, "      if (after !== undefined && after.every((g) => p.triggered.has(g))) {",
  "      if (after === undefined || after.every((g) => p.triggered.has(g))) {", [T]),

 # ---- the resets wait for the triggers and the sweep
 ('reset: the resets begin before every trigger is confirmed', K, MAYBE_RESET,
  "    if (!p.swept || p.resetting || pressOf(p.id) !== p) return;", [T]),
 ("reset: the resets begin before the core's sweep has answered", K, MAYBE_RESET,
  "    if (!p.triggersDone || p.resetting || pressOf(p.id) !== p) return;", [T]),

 # ---- the core's answer
 ("swept: an answer with any number counts for the press under way", K, "      const p = typeof id === 'number' ? pressOf(id) : undefined;",
  "      const p = typeof id === 'number' ? current : undefined;", [T]),

 # ---- the end
 ('end: `kill-over` is not sent', K, "    tell({ type: 'kill-over', id: p.id });" + NL, "", [T]),
 ('end: the press stays under way (still stopping)', K, "    clearPressTimer(p);" + NL + "    current = undefined;" + NL, "    clearPressTimer(p);" + NL, [T]),

 # ---- a press during a press
 ("again: the earlier press's late trigger answers count", K, "callGroup(p, o.triggerGroup, g)));" + NL + "        if (pressOf(id) !== p) return;" + NL,
  "callGroup(p, o.triggerGroup, g)));" + NL, [T]),
 ("again: the earlier press's late reset answers count (and can end it)", K, "callGroup(p, o.resetGroup, g)));" + NL + "        if (pressOf(id) !== p) return;" + NL,
  "callGroup(p, o.resetGroup, g)));" + NL, [T]),
 # a press during a press aborts the earlier press's calls in flight (the first review's nit, 2026-12-01)
 ("again: a new press leaves the earlier press's calls running", K, "      for (const c of [...earlier.calls]) abortCall(c);" + NL, "", [T]),

 # ---- a call's cut-off
 ('cutoff: TRIGGER_CALL_TIMEOUT_MS is not 10 s', K, "export const TRIGGER_CALL_TIMEOUT_MS = 10000;", "export const TRIGGER_CALL_TIMEOUT_MS = 60000;", [T]),
 ('cutoff: a hung call is never cut off', K, CUTOFF, "        t = setTimer(() => {" + NL + "        }, TRIGGER_CALL_TIMEOUT_MS);", [T]),

 # ---- stop()
 ('stop: the calls in flight are not aborted', K, "      for (const c of [...callControllers]) abortCall(c);" + NL, "", [T]),

 # ---- pressUnderWay()
 ('underway: no press is ever under way for a core that starts', K, "    pressUnderWay: () => (stopped ? undefined : current?.id),", "    pressUnderWay: () => undefined,", [T]),
 # ---- decision 52's 142a: the groups a press and the start reset call
 ('groups: the margin group is never called', KG, "  return [...groups, marginGroup];", "  return groups;", [KGT]),
 ('groups: with no perps subaccount the margin group is called', KG, "marginGroup === undefined || perpsSubaccount === null || groups.includes(marginGroup)", "marginGroup === undefined || groups.includes(marginGroup)", [KGT]),
 ('groups: before the key service the margin group is left out', KG, "marginGroup === undefined || perpsSubaccount === null ||", "marginGroup === undefined || typeof perpsSubaccount !== 'number' ||", [KGT]),
 ('groups: a margin ID listed as an event group is listed twice', KG, " || groups.includes(marginGroup)) return groups;", ") return groups;", [KGT]),
 ('groups: a press before the first key read leaves the margin group out', MAIN, "keyService === undefined || !keyService.loaded ? 'unknown'", "keyService === undefined ? 'unknown'", [SRT]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
