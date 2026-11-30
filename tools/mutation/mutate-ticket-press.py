"""Mutation checks for the ticket's one press of Take and Close (fluffyfiesta's decision 15, cut 1): each entry changes one thing, and the named tests must then fail.

Covers the `TicketController` in packages/ui/src/ticket/TicketPanel.tsx (test: TicketPanel.test.tsx). The rules are docs/order-entry.md, "As built (the take order)" and
"As built (step 9e-iii): the one-action Close". What the entries aim at: with no second press, the first press sends, so the controller's own guard is what stops a second send from the window:
- a take: a press while a take of the market is in flight (a double press) or held after an unknown outcome (`TAKE_HOLD_MS`: an unknown take is never resent blind)
  sends nothing;
- a Close: the same, while a Close of the market is in flight or held (`CLOSE_HOLD_MS`).
Each guard has its own entry (4 in all): the in-flight guard is caught by the button's double-press test, the hold by its hold tests.

Behind the window, the gateway's identical-order rule (mutate-gateway-checks.py) refuses the same take again within 5 s, and the one-action Close's busy flag
(mutate-one-action-close.py) refuses a second Close while one runs; the hold's 10 s and the in-flight guard before the request reaches the core are the window's alone.

Not entries: the `offered` test (the view also disables the button, and the gateway judges every order again); the hold's timers and release by a state (tested,
display only: a shorter hold still never resends by itself).

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
P = 'packages/ui/src/ticket/TicketPanel.tsx'
T = 'packages/ui/src/ticket/TicketPanel.test.tsx'

TAKE_GUARD = "    if (!offered || f.taking || f.takeHold !== null) return false;"
CLOSE_GUARD = "    if (!offered || position === null || f.closing || f.closeHold !== null) return false;"

GROUPS = {
    'take': "a take's one press: nothing sent while one is in flight or held after an unknown outcome",
    'close': "a Close's one press: nothing sent while one is in flight or held after an unknown outcome",
}

M = [
 # caught by "a double press of Take sends once: the second, in the same tick before any answer, is held by its own in-flight guard"
 ('take: a press while a take is in flight sends again', P, TAKE_GUARD, "    if (!offered || f.takeHold !== null) return false;", [T]),
 # caught by "a press during the hold after an unknown take sends nothing, ..." and "holds Take after an unknown take, never resends it, ..."
 ('take: a press while a take is held sends again', P, TAKE_GUARD, "    if (!offered || f.taking) return false;", [T]),
 # caught by "a double press of Close sends once: the second, in the same tick before any answer, is held by its own in-flight guard"
 ('close: a press while a Close is in flight sends again', P, CLOSE_GUARD, "    if (!offered || position === null || f.closeHold !== null) return false;", [T]),
 # caught by "holds the Close and the put-back after an unknown Close, ..." and "writes the Close hold against the position pressed at, ..."
 ('close: a press while a Close is held sends again', P, CLOSE_GUARD, "    if (!offered || position === null || f.closing) return false;", [T]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
