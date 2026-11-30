"""Mutation checks for the core's keeping of the kill switch's latch, a guarded path (the core's control channel and the gateway's first check, KaDesk's decision 21 step 1b; docs/stopping.md, "The kill switch and the latch"): each entry changes one thing, and the named tests must then fail.

The sources are packages/core/src/core-control.ts (`init` giving the first state, and the `latch` message's case) and packages/core/src/gateway/latch-state.ts (the pure state); the tests are core-control.test.ts ("the latch") and latch-state.test.ts. What matters most, and what the entries aim at:
- the state starts from `init`'s value, and the `latch` message changes it;
- it fails closed: a value that is not a boolean latches, at the start and on every change, in the core's case and in the state itself;
- a `latch: true` (and a value that is not a boolean) always applies once the state exists, even after a shutdown began, because latching is the safe direction and an order could still be in flight; only `latch: false` keeps the guards (a good `init`, no shutdown begun), docs/stopping.md;
- the gateway gets a read-only view (no `set`), so nothing that reads the latch can clear it.

The same file's `trading-lock` message (step 9c-iii, KaDesk\'s decision 43 point 4) is covered here too (tests: core-control.test.ts, "its trading lock"): the core's `tradingLocked` is undefined until main says otherwise, which the gateway reads as locked (`tradingLocked !== false`, read at each call); a `locked: true`, and a value that is not a boolean, always lock, even after a shutdown began; `locked: false` is taken only after a good `init` and while no shutdown has begun (here `files !== undefined` is not redundant as it is for the latch, since there is no state object to wait for); each outcome says one fixed line to main. The gateway's own use of the lock (`lockSet`, check 3, the look before the commit, `mayStillSend`) is in mutate-gateway-stops.py.

The `production-orders` message (step 11b, KaDesk's decision 51 point 3; tests: core-control.test.ts, "its production-orders setting") has the same shape, with the safe direction being off: the core's `productionOrdersOn` starts false, and the gateway reads `productionOrdersOn === true` at each call; an `on: false`, and a value that is not a boolean, always turn it off, even after a shutdown began; `on: true` is taken only after a good `init` and while no shutdown has begun. Entries are lean (decisions and fail-closed branches, not the lines' wording). The gateway's own reading of it (`productionSettingOn`) is in mutate-gateway-checks.py.

Not entries, on purpose (the change is equivalent, so no test could catch it): dropping `files !== undefined` from the `latch: false` guard, or taking the message without a state, is the same as the state's own guard, because the state exists only after a good `init`, which is what `files` stands for too (`files` is cleared only when `init` fails, and then the state is never made).

Cut to the money path by Kenning's decision 22: 6 entries, one per rule that guards money.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
CC = 'packages/core/src/core-control.ts'
LS = 'packages/core/src/gateway/latch-state.ts'
CT = 'packages/core/src/core-control.test.ts'
LT = 'packages/core/src/gateway/latch-state.test.ts'

GROUPS = {
    'init': 'the first state comes from init',
    'message': 'the latch message changes the state',
    'closed': 'a value that is not a boolean latches (fails closed)',
    'guard': 'a latch is taken only after a good init; a false is not taken once a shutdown began, a true is',
}

M = [
 ('init: the init value is ignored (starts unlatched)', CC, "createLatchState(msg.latched)", "createLatchState(false)", [CT]),
 ('init: the state is not handed on', CC, "deps.onLatchState?.(latchView(latch));", "", [CT]),
 ('message: a good true is ignored', CC, "              latchState.set(true);\n              tellMain('latch: latched');", "              tellMain('latch: latched');", [CT]),
 ('closed: a bad message value unlatches', CC, "              latchState.set(true);\n              tellMain('latch refused", "              latchState.set(false);\n              tellMain('latch refused", [CT]),
 ('closed: the state reads a bad value as unlatched', LS, "typeof value === 'boolean' ? value : true", "typeof value === 'boolean' ? value : false", [LT, CT]),
 ('guard: a true is ignored after a shutdown began', CC, "} else if (msg.latched) {", "} else if (msg.latched && !shuttingDown) {", [CT]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
