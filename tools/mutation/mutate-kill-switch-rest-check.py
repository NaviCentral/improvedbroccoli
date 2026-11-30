"""Mutation checks for main's end of the re-arm's check that none of improvedbroccoli's orders rests, a guarded path: each entry changes one thing, and the named tests must
then fail.

Covers apps/desktop/src/kill-switch-rest-check.ts (`createRestCheck`) and the parts of apps/desktop/src/main.ts that wire it (test: kill-switch-rest-check.test.ts,
which pins main.ts by reading it as text, comments stripped, in its block "main.ts wiring of the re-arm check"). The rules are in the header of the module and in
docs/stopping.md, "As built (step 8b-ii)" (KaDesk's decisions 30 point 4, 32 point 3 and 33).
What the entries aim at:
- not ready: a core that is not ready, a `coreReady` that throws, or one that returns something truthy that is not `true`, is `unchecked` with one fixed line, and
  nothing is sent and no ID is used up;
- an aborted signal: given up before it is asked (the line comes before the readiness check, and `coreReady` is not asked); aborted after the send, `unchecked`
  with the timeout line, the ID no longer waiting, a later answer dropped; a settled check settles once;
- the ID: starts at 1, counts up for the whole run (also past a given-up check), is matched by ID, and is deleted when the check settles; a check that ends
  before it has an ID deletes nothing;
- the send: `{ type: 'rest-check', id, groups }` with the groups copied; a send that throws is `unchecked` with its line;
- the answer mapping: only `none` and `rests` are read as such, anything else is `unchecked`, and the "could not be read" line only when the answer was not
  `unchecked` itself;
- unknown or settled IDs (a string, none, one never sent, one already answered) are dropped with one line, and a check that is waiting stays waiting;
- `onCoreGone`: every waiting check is `unchecked`, with one line; with none waiting, no line;
- each fixed line;
- the guards: a throwing logger, `coreReady`, send, groups, signal, or message never makes `check` reject or `onCoreMessage` throw;
- main.ts: `let restCheck`, `restCheck?.onCoreGone()` first in the supervisor's `onExit`, the routed `rest-check-result` case, `createRestCheck` with its send,
  `coreReady` and log, `restCheck = rests` before the kill switch is built, and `checkNothingRests` with its quit check.

Not entries, on purpose (no test could see a difference, or the change cannot be made on its own):
- `{ once: true }` on the abort listener: an abort fires once, and `done` guards a second finish;
- `let ready = false;` as `true`, or the `ready = false;` in the catch around `coreReady()` removed: either way a throwing `coreReady` leaves `ready` false
  there (one of the two alone changes nothing);
- `pending.get(id as number)` without the `typeof id === 'number'` test: a Map keyed by numbers answers undefined for a string, so the two agree;
- `if (id !== 0)` as `if (true)`: `pending.delete(0)` deletes nothing;
- `pending.clear()` removed from `onCoreGone`: each `settle` already deleted its ID;
- `[...pending.values()]` as `pending.values()`: a Map iterator skips what is deleted during the loop and visits the rest;
- the order of the line and the settling in `onCoreGone`: the lines are the same, and the promises resolve later;
- the `id: id` of the send written as `id: nextId`: the same number at that point;
- the type annotations, the `RestCheckOutcome` import and the comments (the test strips them before it reads main.ts).

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
Entries that change main.ts are caught by the test's text pins, not by behavior.
Cut to the money path by Kenning's decision 22: 6 entries, one per rule that guards money.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
R = 'apps/desktop/src/kill-switch-rest-check.ts'
T = 'apps/desktop/src/kill-switch-rest-check.test.ts'

L_TIMEOUT = "'re-arm check: the core did not answer in time'"
OUTCOME = "        const outcome = msg.outcome === 'none' || msg.outcome === 'rests' ? msg.outcome : 'unchecked';"

M = [
 ('ready: a truthy answer that is not true counts as ready', R, "ready = o.coreReady() === true;", "ready = !!o.coreReady();", [T]),
 ('abort: the abort after the send is checked as none', R, "() => finish('unchecked', " + L_TIMEOUT + ")", "() => finish('none', " + L_TIMEOUT + ")", [T]),
 ('send: no groups are sent', R, "id, groups: [...groups] });", "id, groups: [] });", [T]),
 ('answer: an answer that is not read counts as none', R, OUTCOME, "        const outcome = msg.outcome === 'none' || msg.outcome === 'rests' ? msg.outcome : 'none';", [T]),
 ('answer: none and rests are swapped', R, OUTCOME, "        const outcome = msg.outcome === 'none' ? 'rests' : msg.outcome === 'rests' ? 'none' : 'unchecked';", [T]),
 ('gone: the waiting checks are settled as none', R, "      for (const settle of [...pending.values()]) settle('unchecked');", "      for (const settle of [...pending.values()]) settle('none');", [T]),
]

GROUPS = {
    'ready': 'a coreReady that answers anything but true is not ready',
    'abort': 'an aborted signal after the send is unchecked, never none',
    'send': 'the send carries the groups',
    'answer': "only 'none' and 'rests' are read as such; anything else is unchecked",
    'gone': 'a core that is gone settles every waiting check as unchecked',
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
