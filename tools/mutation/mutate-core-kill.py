"""Mutation checks for the core's side of a press of the kill switch, a guarded path (the core's control channel and the gateway's first check): each entry
changes one thing, and the named tests must then fail.

Covers packages/core/src/core-control.ts: the `kill` and `kill-over` cases of main's messages, `sweepForKill`, `sweepDone` and `answerKill`, the start-up check's
clean report and the quit's wait (tests: core-control.test.ts, its describes "a press of the kill switch: the stopping state", "a press: starting it, and answering
main" and "the quit", and the clean report's two tests in the shard funding's block). The rules are the file's header, decision 43 and docs/latch-removal.md,
"5c-2 as designed". What the entries aim at:
- `kill` sets the stopping state (the gateway then refuses every new order), even after a shutdown began, since stopping is the safe direction;
- `kill-over` clears it only for the newest `kill`'s id, and only before a shutdown;
- a `kill` whose id is unusable still stops, but nothing answers it and no `kill-over` can clear it;
- `kill-swept` answers a press only once a sweep that began after its `kill` is done (`sweepFor === killSeq`, and `sweepFor` set only for a sweep begun fresh, not
  for one already under way), never for a done that comes while no press is under way, and never with no usable id; a simulated run answers at once (it places nothing);
- the start-up check's clean report (`order-groups-clean`, which lets main reset the groups) is held back while a press is under way;
- the owner's quit waits for the sweep only while a press is under way.
Where the sweep is started and halted (the `kill` case's `sweepForKill()`, the build's start for a press already under way, the halt when the press ends) is in
mutate-sweep.py ('begin').

Not entries, on purpose (no test could see a difference, or each of two guards covers the other, or the line is not lean):
- `stoppingState !== undefined` and `files !== undefined` in `kill-over`'s guard: the state is stored, and `files` kept, only by a good `init` (nothing after the
  state is stored can fail it), and `killId` is set only once the state exists;
- `typeof msg.id === 'number'` and `killId !== undefined` in `kill-over`'s guard: with `msg.id === killId`, each covers the other (dropping both would let a
  `kill-over` with no id clear a press whose id was unusable);
- `killSeq === 0` and the stopping test in `sweepForKill`'s first line: each caller has checked already (the `kill` case has just set the state, the build and
  `sweepDone` test it); `sweepStopped` and `killSeq === 0` in `sweepDone`'s first line: a stopped sweep calls no `onDone`, and only a `kill` sets the state;
- `Number.isSafeInteger` in the `kill` case: main sends only whole ids, and its `onSwept` ignores an answer with any other;
- the `catch` blocks of `sweepDone` and `answerKill`, the lines' wording, and `fundingStopsChanged()` (mutate-funding.py's);
- the clean report's trip test (`groupKeeper?.isTripped() !== false`): a trip's rule, not the press's;
- the core's `trading-lock` message: the old script's docstring named it, but none of its entries covered it (the gateway's use of the lock is in
  mutate-gateway-stops.py).

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.

Cut to the money path by Kenning's decision 22: 6 entries (as mutate-core-latch.py), one per rule that guards money. Decision 41 removed the `production-orders`
message; decision 43 (step 5c-2) replaced the latch with the stopping state, `kill` and `kill-over`, and the script was rewritten and renamed: 12 entries.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
CC = 'packages/core/src/core-control.ts'
CTS = ['packages/core/src/core-control.test.ts', 'packages/core/src/core-control-orders.test.ts', 'packages/core/src/core-control-gateway.test.ts', 'packages/core/src/core-control-sweep.test.ts']  # core-control.test.ts, split by area (decision 48)

GROUPS = {
    'kill': 'kill sets the stopping state, even after a shutdown began',
    'over': "kill-over clears it only for the newest kill's id, and only before a shutdown",
    'unusable': 'a kill with an unusable id still stops, but is never answered and no kill-over clears it',
    'answer': 'kill-swept answers only once a sweep begun after the newest kill is done, and never with no usable id',
    'simulated': 'a simulated run answers kill-swept at once (it places nothing)',
    'done': "a sweep's done while no press is under way answers nothing",
    'clean': "the start-up check's clean report is held back while a press is under way",
    'quit': "the owner's quit waits for the sweep only while a press is under way",
}

KILL_OVER = "if (stoppingState !== undefined && files !== undefined && !shuttingDown && typeof msg.id === 'number' && killId !== undefined && msg.id === killId) {"

M = [
 # ---- kill
 ('kill: a kill does not set stopping', CC, "            stoppingState.set(true);" + NL + "            killSeq++;", "            killSeq++;", [*CTS]),
 ('kill: a kill after a shutdown began is ignored', CC, "          if (stoppingState !== undefined) {" + NL + "            stoppingState.set(true);",
  "          if (stoppingState !== undefined && !shuttingDown) {" + NL + "            stoppingState.set(true);", [*CTS]),

 # ---- kill-over
 ("over: a kill-over for an earlier press clears it", CC, KILL_OVER,
  "if (stoppingState !== undefined && files !== undefined && !shuttingDown && typeof msg.id === 'number' && killId !== undefined) {", [*CTS]),
 ('over: a kill-over after a shutdown began clears it', CC, KILL_OVER,
  "if (stoppingState !== undefined && files !== undefined && typeof msg.id === 'number' && killId !== undefined && msg.id === killId) {", [*CTS]),

 # ---- an unusable id
 # core-control.test.ts: "a kill with an unusable id after a good one leaves nothing the earlier press's id can clear or answer"
 ("unusable: a kill with an unusable id leaves the earlier press's id", CC, "              killId = undefined;" + NL, "", [*CTS]),
 ('unusable: a press with no usable id is answered', CC, "    const id = killId;" + NL + "    if (id === undefined) return;" + NL, "    const id = killId;" + NL, [*CTS]),

 # ---- kill-swept only for a sweep begun after the newest kill
 ('answer: a sweep begun before the newest kill answers it', CC, "      if (sweepFor === killSeq) {" + NL + "        eventSweptFor = killSeq;", "      if (true) {" + NL + "        eventSweptFor = killSeq;", [*CTS]),
 ('answer: a sweep under way counts as begun for a later kill', CC, "    if (fresh) sweepFor = killSeq;", "    sweepFor = killSeq;", [*CTS]),
 ('simulated: a simulated run does not answer', CC, "    if (runSynthetic) {" + NL + "      answerKill();" + NL + "      return;", "    if (runSynthetic) {" + NL + "      return;", [*CTS]),
 ('done: a done while no press is under way answers', CC, "      if (killSeq === 0 || answeredFor === killSeq || stoppingState?.isStopping() === false) return;", "      if (killSeq === 0 || answeredFor === killSeq) return;", [*CTS, 'packages/core/src/core-control-perps.test.ts']),
 # ---- the clean report and the quit
 ('clean: the clean report is sent while a press is under way', CC, "if (groupKeeper?.isTripped() !== false || stoppingState?.isStopping() !== false) return;",
  "if (groupKeeper?.isTripped() !== false) return;", [*CTS]),
 ('quit: the quit waits for a sweep with no press under way', CC,
  "return !sweepStopped && sweep !== undefined && stoppingState?.isStopping() !== false && sweep.sweeping() === true;",
  "return !sweepStopped && sweep !== undefined && sweep.sweeping() === true;", [*CTS]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
