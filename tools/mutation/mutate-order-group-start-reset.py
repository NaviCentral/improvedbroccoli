"""Mutation checks for main's start-up reset of the order groups, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers apps/desktop/src/order-group-start-reset.ts and the lines of apps/desktop/src/main.ts that build it (test: order-group-start-reset.test.ts, which pins
main.ts by reading it as text). The rules are the file's header, Kenning's decision 62 and decision 43's 64a (docs/latch-removal.md, "5c-2 as designed"): on the
core's clean report main resets every group it holds, so a press cut short by a quit never leaves one triggered. What the entries aim at:
- the reset is skipped while a press of the kill switch is under way (the press resets the groups itself once its cancels are done, and a reset sent before then
  would undo its triggers); whether one is under way is read again before each group's reset, and an answer that can't be read, or anything but a plain `false`,
  counts as one under way;
- it runs only on the app's first core run: a core restarted mid-session may have missed a trip the dead core never reported, and a reset then could undo it;
- main.ts reads the kill switch's press under way.

Not entries, on purpose (lean, KaDesk's decision 44): the reset's timeout and abort (a reset not confirmed leaves the group as it was and only changes a log line),
the groups looked up at the call (pinned by the same test's text), the fixed log lines, and the guards around a logger or a `groups()` that throws.

New with decision 43, which made the reset run at every start: 6 entries, one per rule that guards money.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
R = 'apps/desktop/src/order-group-start-reset.ts'
MAIN = 'apps/desktop/src/main.ts'
T = 'apps/desktop/src/order-group-start-reset.test.ts'

GROUPS = {
    'press': 'the reset is skipped while a press is under way, read again before each group; unreadable, or anything but false, is a press',
    'retry': 'a reset Kalshi does not confirm is tried again, 1 s doubling to 30 s, while main still holds the group',
    'stop': 'stop() (the quit) ends the retries',
    'once': "it runs only on the app's first core run",
    'wiring': "main.ts reads the kill switch's press under way",
}

M = [
 # ---- a press under way
 ('press: the reset is not skipped while a press is under way', R, "      return o.pressing() !== false;", "      return false;", [T]),
 ('press: a press that cannot be read counts as none', R, "      return o.pressing() !== false;" + NL + "    } catch {" + NL + "      return true;",
  "      return o.pressing() !== false;" + NL + "    } catch {" + NL + "      return false;", [T]),
 ('press: only a plain true counts as a press', R, "      return o.pressing() !== false;", "      return o.pressing() === true;", [T]),
 ('press: a press begun after the first check does not stop the resets', R,
  "    if (isPressing()) {" + NL + "      logPressing();" + NL + "      return;" + NL + "    }" + NL + "    if (!stillHeld(id)) return;" + NL,
  "    if (!stillHeld(id)) return;" + NL, [T]),
 # ---- the retries (the first review's should-fix, 2026-12-01: the start-up reset is what resets a group a quit left triggered mid-press)
 ('retry: a reset that is not confirmed is not tried again', R, "        void attempt(id, Math.min(wait * 2, RETRY_MAX_MS));" + NL, "", [T]),
 ('retry: the wait between tries is not capped at 30 s', R, "Math.min(wait * 2, RETRY_MAX_MS)", "wait * 2", [T]),
 ('retry: a group main no longer holds is still tried', R, "    if (!stillHeld(id)) return;" + NL, "", [T]),
 ('stop: stop() leaves the retries armed', R, "      stopped = true;" + NL, "", [T]),
 # ---- the first core run only
 ('once: every clean report resets', R, "      done = true;" + NL, "", [T]),
 # ---- main's wiring (read as source)
 ('wiring: main reads no press', MAIN, "      pressing: () => killSwitch?.pressUnderWay() !== undefined,", "      pressing: () => false,", [T]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
