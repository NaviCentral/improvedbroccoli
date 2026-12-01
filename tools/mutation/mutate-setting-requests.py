"""Mutation checks for the page's requests to change the trading lock and the caps (Kenning's decision 55), a guarded path: each entry changes one thing, and the named tests must then fail.

Covers the handlers that main registers for the page's requests, in apps/desktop/src/trading-lock-ipc.ts (the unlock; test: trading-lock-ipc.test.ts)
and caps-lift-ipc.ts (lift; test: caps-lift-ipc.test.ts). Only the two requests that open the way to orders are covered (an unlock, a lift); lock and
restore are the safe direction and are never refused, so a mutant of them can only make the app safer. What the entries aim at:
- the unlock is answered only to a trusted sender (the app's own page), and not once a quit has begun (nothing is unlocked while the app closes);
- lifting the caps is refused once a quit has begun ('refused'), before the holder is asked.

Not entries, on purpose: the sender check of lift (the same one line as the state handlers' and the unlock's, each fail-closed by its own test, and the page can
only reach the handlers through the preload, which names them); the holder's own refusal (the lift while a press of the kill switch is under way, decision 43's 66a: its entry is in mutate-caps-lift.py);
the fixed log phrase, and `onUnlockRefused` (the audit's note, not a limit).

Added for Kenning's decision 55: 4 entries, one per fail-closed branch that guards the way to orders. The 300-entry cap was held by trimming 4 entries, each subsumed by a sibling (noted in
mutate-gateway-checks.py, mutate-gateway-exposure.py, mutate-gateway-state.py and the since-deleted mutate-production.py). Decision 41 (the production-orders switch
removed) deleted production-orders-ipc.ts and the turn-on's entry ('turn-on: a quit that has begun does not refuse it'), and mutate-production.py with it: this script
holds 3 entries.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
D = 'apps/desktop/src/'
TL, TLT = D + 'trading-lock-ipc.ts', D + 'trading-lock-ipc.test.ts'
CL, CLT = D + 'caps-lift-ipc.ts', D + 'caps-lift-ipc.test.ts'

GROUPS = {
    'unlock': 'the unlock request is answered only to a trusted sender, and refused once a quit has begun',
    'lift': 'lifting the caps is refused once a quit has begun, before the holder is asked',
}

M = [
 # ---- the unlock
 ('unlock: the sender is not checked', TL, "  handle(TRADING_LOCK_UNLOCK_CHANNEL, async (e): Promise<boolean> => {" + NL + "    try {" + NL + "      if (!isTrusted(e)) return false;" + NL,
  "  handle(TRADING_LOCK_UNLOCK_CHANNEL, async (e): Promise<boolean> => {" + NL + "    try {" + NL, [TLT]),
 ('unlock: a quit that has begun does not refuse it', TL, "      if (quitting()) return false;" + NL, "", [TLT]),
 # ---- lifting the caps
 ('lift: a quit that has begun does not refuse it', CL, "      if (quitting()) return 'refused';" + NL, "", [CLT]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
