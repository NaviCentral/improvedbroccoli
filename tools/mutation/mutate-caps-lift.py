"""Mutation checks for the owner's 24-hour lift of the caps (step 13b, KaDesk's decision 59 points 5 to 7), a guarded path: each entry changes one thing, and the named tests must then fail.

Covers apps/desktop/src/caps-lift-holder.ts (test: caps-lift-holder.test.ts), main's one in-memory holder of the lift. The box and the tray's caps items are retired (Kenning's decision 55:
the page asks its own confirmation and its status line sets the caps; the tray keeps the kill switch), so no entry aims at them, and main's wiring is pinned by main-caps-lift.test.ts,
which reads main.ts as text, not by an entry here. The page's request to lift is guarded by mutate-setting-requests.py (the handler's refusal once a quit has begun), and the
caps' own rules in the gateway and the group keepers by mutate-gateway-lift.py, mutate-gateway-exposure.py (group 'lift') and mutate-group-keeper.py.
Lean (KaDesk's decision 44): decisions, limits and fail-closed branches only. The five entries, all in the holder, aim at:
- the lift is never saved: every holder starts with the caps holding;
- it lasts exactly 24 hours;
- it is refused while a press of the kill switch is under way (`isPressing`), a press that can't be read counting as under way;
- a read of the state after its end looks at the clock, so the caps are restored;
- each press of the kill switch (`onPress`) ends it.

Not entries, on purpose: the other ways it ends and the timer (the owner's restore, the quit, the timer that waits at most a minute and is set again), who is told and in what order,
the resend at the core's ready, the log lines' wording, the page's band and the IPC handlers' display (covered by the text pins of preload-channels.test.ts and by the
handlers' own tests), and a guard around code that can't throw. The holder's refusal once stopped is main's `quitBegun()` check, pinned by main-caps-lift.test.ts.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
Cut to the money path by Kenning's decision 22: 6 entries, one per rule that guards money; one more went for the 300-entry cap (2026-11-23): 'lift: latched is not looked at',
subsumed by 'lift: a latch that cannot be read counts as clear' (since decision 43 the kill switch has no latch, and that entry is 'lift: a press
that cannot be read counts as none'): 5 entries.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
D = 'apps/desktop/src/'
H = D + 'caps-lift-holder.ts'
TH = D + 'caps-lift-holder.test.ts'

GROUPS = {
    'start': 'the lift is never saved: every holder starts with the caps holding',
    'lift': 'the lift lasts 24 hours, is refused while a press is under way (unreadable counts as one) and once quitting, and a second lift does not extend it',
    'expire': 'the lift ends at its end by the timer or by a read of the state; no wait is longer than a minute, an early timer is set again and a stale one does nothing',
    'end': "a press of the kill switch and the owner's restore end it, and the timer with it; restoring while the caps hold tells nobody",
}

M = [
 # ---- the start
 ('start: a new holder starts lifted', H, "  let liftedUntil: number | null = null;", "  let liftedUntil: number | null = Number.MAX_SAFE_INTEGER;", [TH]),
 # ---- lifting
 ('lift: it lasts longer than 24 hours', H, "const until = now() + CAPS_LIFT_MS;", "const until = now() + CAPS_LIFT_MS * 2;", [TH]),
 ('lift: a press that cannot be read counts as none', H, "        let pressing = true;", "        let pressing = false;", [TH]),
 # ---- expiring
 ('expire: a read of the state does not look at the clock', H, "    state() {" + NL + "      expireIfDue();" + NL, "    state() {" + NL, [TH]),
 # ---- ending
 ('end: a press of the kill switch does not end it', H, "        restoreNow('kill switch');", "        undefined;", [TH]),
 # ---- who is told
 # ---- the box
 # ---- the tray
 # ---- main's wiring (read as source)
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
