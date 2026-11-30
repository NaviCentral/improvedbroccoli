"""Mutation checks for the kill switch's sweep, a guarded path (the order gateway's neighbour; step 9d-ii): each entry changes one thing, and the named tests must then fail.

Covers
- packages/core/src/kill-switch/sweep.ts (the whole module; test: sweep.test.ts);
- the core's wiring of it in packages/core/src/core-control.ts (built, started on a latch and at start when latched, halted, stopped, the quit's wait for it,
  the session end that cuts the wait; test: core-control.test.ts, the block "the kill switch's sweep (step 9d-ii)"). Not here: the `startSweep();` calls
  in `init` and in the orders side (wiring, which Kenning's decision 22 leaves out);
- main's side of the quit: apps/desktop/src/shutdown.ts (the reason, the 7 s user grace, the second message of a session end; test: shutdown.test.ts) and
  `askCore`, `tellCoreSessionEnd` and the two `beginShutdown` calls in apps/desktop/src/main.ts (test: main-shutdown-reason.test.ts, which reads main.ts's source).
The rules are docs/stopping.md ("As built (step 9d-ii)") and KaDesk's D45 points 5, 6 and 8. Lean entries (KaDesk\'s D44 point 2): decisions, limits,
fail-closed branches, and the rules that keep data out of the logs.
What the entries aim at:
- which orders it targets: improvedbroccoli's rows of the store (`source`), the listed orders matched by order ID or by client order ID, those of an order group main
  holds (and no other group), a lower-case UUID the store holds as improvedbroccoli's (ended rows included; a failed read counts as not improvedbroccoli's and makes the round not
  done), the store's accepted and cancel-asked orders the list does not show (only the trading account's rows when the account is an integer 0 to 63, any
  account's when none is set; a row committed or unknown in any account still holds `done` back), and never an order improvedbroccoli did not place;
- the list read: the filters (resting, 1000 a page, the cursor passed on), the trading account (step 12b, KaDesk's decision 57 point 1: asked at each round; an integer 1 to 63 is named as `subaccount`; 0, anything else or a throw names none, so every subaccount is read; each bound, the integer check, always none, always 0, 0 named and an account asked once are entries; the core gives the sweep the account keys' account at each call), `SWEEP_PAGES`, a failed, rejected or skipped page, the end of the cursor;
- the cancels: the batch size (`batchSize()`, the halved cap), the `kill` priority, the latch checked before each batch, `SPLIT_ON`'s six codes and only those
  (each removed, two others added, every code split), a batch of one never split, the halving, the entries sent again; a `not-found` entry proved by `getOrder`
  (canceled or executed only; absent and a failed read prove nothing), the steps written for the key;
- done only when everything holds (a complete list, caught up, none of improvedbroccoli's listed, every target cancelled or proved gone, none committed or unknown), the
  caught-up bar (`>=`, the offset, the margin, the start time, an offset not measured, a failed read) and the store read failing;
- the retry backoff (1 s, doubling, 30 s; the order of the two lines), the constants;
- when it runs and stops: `start` (a start while under way, the start time, the size cap, the first round), `sweeping`, `halt` (the epoch, the timer cleared,
  the line), `nudge` (the timer cleared, the round run), `stop` (the flag, the timer cleared), a round cut by a stop or a halt at each of its awaits, a round
  that sees the latch cleared, the timer's arming and its failure;
- the lines that must stay free of data: a log that throws is harmless;
- the core's wiring: what the sweep is given (the order client, the ledger, `record`, the read key's timestamp at the interactive priority and rejecting with no
  key, the offset, `batchSize` as capacity over `CANCEL_COST` and at least 1, `groupIds` as init's, the keeper's reported and its saved group, no repeat, at most
  100, the newest), when it is not built (simulated, a part missing), when it starts (a latch turning set, a start latched, not a clear), halts and says one
  fixed line when a start throws, and the order of the stops (the sweep, then the gateway, then the writer);
- the quit: waited for only for `reason: 'user'` with the latch set and a sweep under way, the nudge first, at most `QUIT_WAIT_MS`, the cut-short line only when
  the sweep still goes, a session end during the wait ending it at once (and nothing else doing so); main's reason on `askCore`, the 7 s user grace, the second
  `session-end` message sent once and only after a user quit, and the two `beginShutdown` calls.

Not entries, on purpose (no test could see a difference, or each of two guards covers the other, or the line is not lean):
- `seen.has(read.cursor)` (a repeated cursor): it ends the read sooner than `SWEEP_PAGES` would, and both give an incomplete list;
- `!Array.isArray(open)`: without it `open.filter` throws into `runRound`'s catch, which gives the same failed round;
- `typeof offset === 'number' && Number.isFinite(offset)` taken as true: an offset not measured makes the bar NaN, and `ts >= NaN` is never caught up (the
  `-Infinity` case is an entry, below);
- the `cut()` after `proveGone` in `round`: `proveGone` has its own `cut()` (an entry), and a cut round's outcome is dropped by `runRound`'s `stopped` and epoch checks;
- the `if (outcome.kind === 'rearmed')` block in `runRound`: a latch still cleared is caught by the next block, which says the same line;
- `stopped ||` in `start()`: a stopped sweep that starts again only sets `active`, the start time and the counters, and `runRound`, `sweeping()`, `current()`,
  `nudge()` and `halt()` each check `stopped` first, so no round, timer, line or step follows, and `sweeping()` stays false;
- `!stopped &&` in `sweeping()` and `stopped ?` in `current()`: `stop()` clears `active` too, and the core stops the sweep only after the quit's wait;
- `running !== undefined` and `!hasTimer` in `nudge`, `running !== undefined` in `runRound`: a timer is armed only after a round ends, so each covers the others;
- `if (r === undefined) continue;` for an entry missing from a batch answer: `r.kind` throws into the round's catch, which leaves the same order for the next round;
- the second `if (stopped) return;` before `arm`: nothing awaits between the first one (and the epoch check) and it;
- `counts !== lastCounts` and the reset of `lastCounts` (how often a round line repeats), the waiting line's choice and every line's wording, the `ms / 1000`
  seconds, and a line carrying a key, an ID, a ticker or Kalshi's text (only counts leave `round`, so a leak needs a new field; the lines test covers it);
- `now`'s, `setTimer`'s and `clearTimer`'s defaults and the default timer's `unref` (a process detail), and the outer `catch` of `start`, `nudge` and `halt` (guards
  around code that can't throw);
- core-control.ts: the latch listener's `if (sweepStopped) return;` and `sweepUnlisten?.()` in `stopSweep` (each covers the other), `sweepStopped ||` and
  `shuttingDown ||` in `startSweep`'s first line (the same), `stopSweep` in `init`'s catch (the sweep is built by the last step, after everything that can
  fail `init`), `latch.isLatched() !== false` read as `=== true` (the latch holds only booleans), `if (sweepStopped) return;` at the top of `stopSweep` (the
  shutdown's steps run once), `current.catch(() => undefined)` in the race and the outer `catch` of `waitForSweepAtQuit` (the same), `endSweepWait = undefined`
  in the `finally` (a spent `resolve` is harmless), `clearTimeout` of the real wait timer (a process detail), and the `sweep !== undefined &&` of
  `quitWaitsForSweep` (a throw there is caught and answers false), and, in `startSweep`, the `sweep !== undefined` of the first line (a second call to it never
  comes after the build: the first call, from the catalog side, finds the order client not yet built and returns, and the only other call, from the order client's
  build, comes once; a simulated run, where the order is the other way round, returns at `runSynthetic`), the `latch === undefined` of the guard (`latchState` is set
  in `init` before the order client is built, and the call that comes before it returns at the order client), and `sweep = undefined` in the catch (the catch is
  reached only from the builder, where `sweep` is still undefined: the latch's own `onChange` and `isLatched` cannot throw);
- shutdown.ts: `finished` in `finishNow` (exit once; not about the reason or the grace) and `reportedGroups`'s `.slice(-REPORTED_GROUPS_MAX)` (`heldGroupIds` caps
  at 100 too);
- the order of the clock read before the list read (`round`'s comment: "Kalshi's clock first"): no test pins the order, and moving the 15-line block takes
  a rewrite of the round; a gap, to close with a test that records the order of the two calls.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
Cut to the money path by Kenning's decision 22: 15 entries, one per rule that guards money.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
P = 'packages/core/src/kill-switch/sweep.ts'
T = 'packages/core/src/kill-switch/sweep.test.ts'
CC = 'packages/core/src/core-control.ts'
CT = 'packages/core/src/core-control.test.ts'


def L(*lines):
    """The lines joined with a line break."""
    return NL.join(lines)


# ---- sweep.ts
DONE_LINE = "const done = complete && caughtUp && listed.size === 0 && pending === 0 && !unsettled;"
CUT = "if (cut()) return { kind: 'cut' };"

M = [
 # ---- which orders
 ('target: a store read that fails does not make the round not done', P, None,
  sub(("complete = false; // a read that failed proves nothing: the round is not done", "")), [T]),

 # ---- the pages
 ('page: more pages than SWEEP_PAGES is taken as a complete list', P, L("      if (page >= SWEEP_PAGES) {", "        complete = false;", "        break;"), L("      if (page >= SWEEP_PAGES) {", "        break;"), [T]),
 ('page: a page that is rejected is taken as the end of a complete list', P,
  L("      } catch {", "        complete = false;", "        break;", "      }", "      " + CUT),
  L("      } catch {", "        break;", "      }", "      " + CUT), [T]),

 # ---- a batch refused whole
 ('split: a batch of one is split again', P, "SPLIT_ON.has(outcome.code) && batch.length > 1", "SPLIT_ON.has(outcome.code) && batch.length >= 1", [T]),
 ('split: the entries are not sent again', P, "        queue.unshift(...batch);" + NL, "", [T]),

 # ---- an entry's result
 ('prove: a not-found entry counts as gone without a lookup', P, "const proved = await proveGone(t, cut);", "const proved: 'gone' | 'absent' | 'no' = 'gone';", [T]),

 # ---- the cancels
 ('batch: the cancels go at the normal priority', P, "          'kill'," + NL, "", [T]),

 # ---- the latch
 # survivor?
 ('latch: a latched() that throws counts as cleared', P, L("      return true;", "    }", "  };", "  const batchLimit"), L("      return false;", "    }", "  };", "  const batchLimit"), [T]),

 # ---- done
 ('done: an incomplete list is done', P, DONE_LINE, "const done = caughtUp && listed.size === 0 && pending === 0 && !unsettled;", [T]),
 ('done: a round that is not caught up is done', P, DONE_LINE, "const done = complete && listed.size === 0 && pending === 0 && !unsettled;", [T]),
 ('done: a list that still shows an order of improvedbroccoli\'s is done', P, DONE_LINE, "const done = complete && caughtUp && pending === 0 && !unsettled;", [T]),
 ('done: a target not cancelled or proved gone is done', P, DONE_LINE, "const done = complete && caughtUp && listed.size === 0 && !unsettled;", [T]),
 ('done: an order committed or unknown in the store is done', P, DONE_LINE, "const done = complete && caughtUp && listed.size === 0 && pending === 0;", [T]),

 # ---- when it starts (core-control.ts)
 ('begin: a latch turning set does not start it, a clear does', CC, "        if (latched) {" + NL + "          begin();", "        if (!latched) {" + NL + "          begin();", [CT]),
 ('begin: a sweep is not started at its build when improvedbroccoli is latched', CC, "      if (latch.isLatched() !== false) begin();" + NL, "", [CT]),
]

GROUPS = {
    'target': "which orders it targets: a store read that fails makes the round not done",
    'page': "the pages: SWEEP_PAGES, a rejected page, each making the list incomplete",
    'batch': "the cancels: the kill priority",
    'split': "a batch refused whole: never a batch of one, the entries sent again",
    'prove': "an entry's result: a not-found entry proved by getOrder",
    'latch': "the latch: a latched() that throws counts as set (not cleared)",
    'done': "done only when the list was complete, Kalshi caught up, none of improvedbroccoli's listed, every target gone, none committed or unknown",
    'begin': "when it starts: a latch turning set starts the sweep, a clear does not",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
