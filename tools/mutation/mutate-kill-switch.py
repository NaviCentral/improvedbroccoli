"""Mutation checks for main's kill switch logic, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers apps/desktop/src/kill-switch.ts (test: kill-switch.test.ts). The rules are docs/stopping.md, "How the parts fit" (the re-arm), "The kill switch and the
latch" (the sequence) and "As built (step 8a): the trigger and the reset" (the resets of the re-arm). What the entries aim at:
- the press: logs its fixed phrase, bumps its counter before any await, calls the holder without awaiting (latch, then flag, then the loop, so a trigger never waits behind
  a file save, and a failed latch never skips the trigger), sets the flag and starts the loop only when groups are live, and emits its state at the end;
- the trigger loop: each round triggers the groups not yet confirmed (a throw, a timeout after 10 s or anything but 'confirmed' counts as a retry), clears the flag once all
  are confirmed (a failed clear is tried again; no group at all clears it too; a press or a group during the clear sets it again and triggers afresh), backs off 1 s doubling
  to 30 s, never saves the flag itself (the holder retries that), starts no second loop, hurries the next round at a second press during a backoff, and with no trigger
  function (and groups) logs once and stays pending;
- late groups: the holder's status calls start the loop for an unconfirmed group when latched, after a press, with a pending flag or after `resumeAtStart()` (whose
  groups are counted as confirmed), and never for a plain start; while the loop runs they set a flag that a failed clear left false, and a group the loop has not called yet
  hurries a waiting loop; a round with a group to trigger and no flag sets it again;
- group calls (`callGroup`, the trigger's and the reset's): each gets an AbortSignal, aborted at its 10 s timeout and at `stop()`; an abort settles the call as a retry, so a re-arm
  waiting on a reset does not hang at `stop()`; a logger that throws harms neither the press nor the loop;
- `rearm()`: not latched, busy, trigger-pending (also while the loop runs), the dialog (cancelled, or 'not-asked' for anything else, a throw included), a quit (`stopped`) during the dialog
  ends it 'not-asked' before any reset, a press during the dialog wins, the re-checks after the dialog, the holder's rejections mapped to their outcomes, and `rearming` back to false at the end;
- the resets (step 8a): after the confirmation and its checks and before `holder.rearm()`, one per group (a copy of the list), none and no `resetGroup` needed with no group, 'reset-failed'
  with groups and no `resetGroup`, with a group list that cannot be read, or when any reset is not 'confirmed' (a throw, a timeout and an abort included), `rearming` true throughout; the
  groups just reset are forgotten as confirmed; a press during them is looked at first (before the reset results): `endLoop`, `confirmed.clear`, the flag and a new loop, 'latched-again';
  every end of the re-arm after the resets began other than 'rearmed' (a failed reset, a trigger that became pending, a latch no longer set, the holder's failure) triggers the groups again
  (`triggerAgain`, which replaces a running loop except after the holder's failure); the log lines carry counts, never a group ID;
- "only once nothing rests" (step 8b-ii; KaDesk's decisions 30 point 4, 32 point 3 and 33): after the confirmation and its checks and before any reset, `checkNothingRests` is asked once with a copy of
  the groups (`callCheck`: a signal, a 30 s timeout and a tracked controller, so `stop()` aborts it; a timeout, an abort, a rejection, a throw and any value but 'none' or 'rests' are
  'unchecked'); no check given, an unreadable group list or 'unchecked' end `rest-unchecked`, 'rests' ends `orders-rest`, `stop()` and a press during it end `not-asked` and
  `latched-again` (before the answer is looked at), then a trigger pending or a latch no longer set are looked at again, and a group that appeared during the check ends
  `rest-unchecked`; each leaves the latch set and resets nothing; the fixed log lines;
- the trip (KaDesk's decision 32 point 2): a press from 'trip' sets the in-memory `tripped` flag (no other source does, whether or not the latch was already set), before the holder's latch so a
  state told during the press already carries it; only a successful re-arm (`rearmed`) clears it, and every other outcome of the re-arm and a later press of any source leave it set;
  a new kill switch and `resumeAtStart()` leave it false;
- `state()` and `onState`: the five fields (`tripped` included, and compared by `emit`), one emit per change, a throwing listener harms nothing;
- `resumeAtStart()` retries any pending flag (groups or not); `stop()` clears the timers and stops the rounds.

An entry that changes two places does so because the code guards the same thing twice (a stale loop id and `stopped`): the mutant removes both, so a test can see it.

Not entries, on purpose (the change is equivalent, so no test could catch it):
- `stop()`'s clearing of the call timeouts (`callTimers`, its `add`, its `delete` and its `clear`): `stop()` then aborts every call, an abort settles the call, and settling clears its
  own timeout, so the timeout is cleared either way (the entry 'stop: the timeouts of the calls in flight are not cleared' went for this reason);
- `finish('retry')` before `abortCall(controller)` in the timeout's callback taken alone: the abort settles the call as a retry just the same (the entry 'loop: a call has no timeout' removes both);
- `{ once: true }` on the abort listener: an AbortSignal fires `abort` once, and `finish` ignores a second call;
- `r !== 'confirmed'` against `r === 'retry'` in the reset results: `callGroup` answers only 'confirmed' or 'retry';
- the `catch` in `abortCall`: `AbortController.abort()` does not throw;
- step 8b-ii's `callCheck`, as for `callGroup`: its timer's `callTimers.add` and `callTimers.delete`, and its controller's `callControllers.delete` (`stop()` aborts every
  check, an abort settles it, and settling clears its own timeout; aborting a settled one changes nothing), and the `if (done) return;` in its `finish` (a second call
  only resolves a settled promise again, clears a cleared timer and deletes a deleted controller);
- `callCheck`'s abort listener answering 'none' instead of 'unchecked': the abort comes from the timeout (which has already finished the check 'unchecked') or from
  `stop()`, and the re-arm's `stopped` test, made first, then gives 'not-asked' whatever the check said;
- `callCheck` passing on any value (`finish(r)`), and the re-arm's `rests !== 'none'` written as `rests === 'unchecked'`: the re-arm refuses everything but 'none',
  and `callCheck` answers only 'none', 'rests' or 'unchecked', so each change refuses the same answers the same way.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.

Cut to the money path by Kenning's decision 22: 26 entries, one per rule that guards money.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
K = 'apps/desktop/src/kill-switch.ts'
T = 'apps/desktop/src/kill-switch.test.ts'

GROUPS = {
    'press': 'the press logs its phrase, counts itself first, calls the holder without awaiting (latch, flag, loop), sets the flag and starts the loop only with live groups, and emits at its end',
    'loop': 'each round triggers the unconfirmed groups, a throw or a 10 s timeout is a retry, and the flag is cleared only once all are confirmed (an empty round clears it too)',
    'late': 'a group that is not triggered yet is triggered when the holder says so (not at a plain start), the flag is set again while the loop runs, and a late group hurries a waiting loop',
    'rearm': 'the re-arm refuses when not latched, busy or pending, asks the owner, ends at a quit, lets a press during the dialog win, looks again and maps the holder outcomes',
    'reset': 'the re-arm resets every group after the confirmation and its checks and before the holder re-arms, refuses on any failure, lets a press during the resets win, and triggers the groups again at any end but rearmed',
    'rests': "the re-arm asks the core's check that nothing rests once, after the dialog's checks and before the resets: rests is orders-rest, anything but none is rest-unchecked, a quit or a press during it wins, and a group that appeared is refused",
    'resume': 'resumeAtStart retries any pending flag, with groups or without, and counts the groups of a file with no pending trigger as confirmed',
    'trip': "a 'trip' press (and no other) sets the in-memory tripped flag before the holder latches, nothing but a successful re-arm clears it, and a later press of any source keeps it",
}

LATCH = "      latchDone = quiet(holder.latch(), 'the kill switch press failed');"
FLAG = "        void quiet(holder.setTriggerPending(true), 'the kill switch press failed');"
START = "        startLoop();"
NO_CHECK = "      if (!checkNothingRests) return done('rest-unchecked', \"re-arm refused: the check that none of improvedbroccoli's orders rests is not available; still latched\");" + NL
CK_CALL = "      const rests = await callCheck(checkNothingRests, checkGroups);" + NL
UNCH_LINE = "      if (rests !== 'none') return done('rest-unchecked', \"re-arm refused: the check that none of improvedbroccoli's orders rests could not be made; still latched\");" + NL
PRESS_CHK = "      if (pressCount !== pressesBefore) return done('latched-again', 're-arm: the kill switch was pressed during the check');" + NL
PRESS_BLOCK = ("        if (pressCount !== pressesBefore) {" + NL + "          endLoop();" + NL + "          confirmed.clear();" + NL + "          setFlag();" + NL
               + "          startLoop();" + NL + "          return done('latched-again', 're-arm: the kill switch was pressed during the reset');" + NL + "        }" + NL)
TRIP_SET = "      tripped = true;"

M = [
 ('press: the latch is left out', K, LATCH + NL, "", [T]),
 ('press: the latch is awaited before the trigger', K, LATCH, "      await (latchDone = quiet(holder.latch(), 'the kill switch press failed'));", [T]),
 ('press: a failed latch skips the trigger', K, None, sub(
  ("    } catch {" + NL + "      log('the kill switch press failed');" + NL + "    }" + NL + "    log(`kill switch pressed (${source})`);" + NL + "    // Apart from the latch: a failure of it never skips the trigger." + NL + "    try {" + NL, "    log(`kill switch pressed (${source})`);" + NL)), [T]),
 ('press: no flag with live groups', K, FLAG + NL + START, START, [T]),
 ('press: the loop is not started', K, FLAG + NL + START, FLAG, [T]),
 ('trip: tripped is never set', K, TRIP_SET + NL, "", [T]),
 ('trip: tripped is cleared at any end of the re-arm', K, "      rearming = false;" + NL + "      emit();", "      rearming = false;" + NL + "      tripped = false;" + NL + "      emit();", [T]),
 ('loop: a rejected call counts as confirmed', K, "          () => finish('retry')," + NL + "        );", "          () => finish('confirmed')," + NL + "        );", [T]),
 ('loop: a call that throws at once counts as confirmed', K, "      } catch {" + NL + "        finish('retry');", "      } catch {" + NL + "        finish('confirmed');", [T]),
 ('loop: anything but confirmed counts as confirmed', K, "(r) => finish(r === 'confirmed' ? 'confirmed' : 'retry'),", "(r) => finish(r === 'retry' ? 'retry' : 'confirmed'),", [T]),
 ('loop: a timeout counts as confirmed', K, "          finish('retry');" + NL + "          abortCall(controller);", "          finish('confirmed');" + NL + "          abortCall(controller);", [T]),
 ('loop: the flag is cleared when any group is confirmed', K, "if (holder.groups().every((g) => confirmed.has(g))) {", "if (holder.groups().some((g) => confirmed.has(g))) {", [T]),
 ('loop: a press during the clear does not trigger afresh', K, "            confirmed.clear();" + NL + "            void quiet(", "            void quiet(", [T]),
 ('loop: a retry is not scheduled', K, "    if (id === loopId && !stopped) scheduleNext(id);" + NL + "  };" + NL + NL + "  const startLoop", "  };" + NL + NL + "  const startLoop", [T]),
 ('late: the status change does not start the loop', K, "    startLoop();" + NL + "  });", "  });", [T]),
 ('resume: the loop is not started', K, "      if (holder.triggerPending()) startLoop();", "      if (holder.triggerPending()) void 0;", [T]),
 ('rearm: not latched is not checked', K, "    if (!holder.isLatched()) return done('not-latched', 're-arm: not latched');", "", [T]),
 ('rearm: a running loop does not refuse the re-arm', K, "    if (holder.triggerPending() || loopRunning) return done('trigger-pending', 're-arm refused: a trigger is pending');", "    if (holder.triggerPending()) return done('trigger-pending', 're-arm refused: a trigger is pending');", [T]),
 ('rearm: any answer confirms', K, "      if (answer !== 'confirmed') return done('not-asked', 're-arm: the confirmation could not be shown');" + NL, "", [T]),
 ('rearm: a press during the dialog is not noticed', K, "      if (pressCount !== pressesBefore) return done('latched-again', 're-arm: the kill switch was pressed during the confirmation');" + NL, "", [T]),
 ('reset: groups with no reset function are re-armed without a reset', K, "if (groups.length > 0) {", "if (groups.length > 0 && resetGroup) {", [T]),
 ('reset: a press during the resets is not noticed', K, PRESS_BLOCK, "", [T]),
 ('reset: one failed reset is not enough to refuse', K, "if (failed > 0) {", "if (failed > 1) {", [T]),
 ('rests: no check given is re-armed without a check', K, None, sub(
  (NO_CHECK, ""),
  (CK_CALL, "      const rests = checkNothingRests ? await callCheck(checkNothingRests, checkGroups) : 'none' as const;" + NL)), [T]),
 ('rests: a press during the check is not noticed', K, PRESS_CHK, "", [T]),
 ('rests: an answer that is not none is not refused', K, UNCH_LINE, "", [T]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
