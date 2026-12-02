"""Mutation checks for main's order group trigger and reset, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers apps/desktop/src/order-group-calls.ts (test: order-group-calls.test.ts), the calls a press of the kill switch makes (its triggers and its resets) and the
start-up reset's (decision 43). The rules are docs/stopping.md, "The kill switch". The group's index is looked up in main's order groups holder
(order-groups-holder.ts) and checked with `isExchangeIndex` (order-groups-file.ts).
What the entries aim at:
- an aborted signal is 'retry' with no call (and no unavailable line);
- the key service is looked up at call time: a getter that returns undefined or throws is 'retry', and its line is written once until a call is made
  again, kept apart for trigger and reset;
- 'done' and 'not-found' are 'confirmed' and 'not-found' is logged; 'no-key', 'failed', an unknown value, a rejection and a throw are 'retry';
  a non-promise answer is handled;
- an abort while the call is pending is 'retry' at once, a later settle (an answer or a rejection) changes nothing and writes nothing;
- the abort listener is added once, removed once settled (after an answer, a rejection and a throw), and is the right function for the right event;
- the action, the ID and the signal are passed on, and trigger and reset each pass their own action;
- a logger that throws harms nothing, and no log line has the group ID or an error's text;
- nothing rejects.

Not entries, on purpose (no test could see a difference):
- `caller = undefined;` in the catch around the getter: `caller` is declared without a value, so it is undefined already;
- the inner catch around `caller.orderGroupCall(...)` (its `return finish('retry')`, or a throw there): the outer catch does the same thing (`finish('retry')`),
  so a synchronous throw from the call is 'retry' either way, with the same listener removal;
- `{ once: true }` on the listener: `finish` removes the listener whenever it settles, so a listener that fired is already gone;
- the order of `finish`'s listener removal and `resolve(result)`: nothing runs between them.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.

Cut to the money path by Kenning's decision 22: 5 entries, one per rule that guards money, and 2 for Kenning's decision 39 (an unknown index is never confirmed, and the saved index reaches the key service).
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
R = 'apps/desktop/src/order-group-calls.ts'
T = 'apps/desktop/src/order-group-calls.test.ts'

GROUPS = {
    'margin': "the margin group main holds goes to the key service's margin call, with no exchange index; every other group to the event call (decision 52's 142a)",
    'getter': 'the key service is looked up at call time; a missing or throwing one is retry, its line written once until a call is made',
    'answer': "'done' and 'not-found' are confirmed ('not-found' logged); every other answer, a rejection and a throw are retry",
    'pending': 'an abort while the call is pending is retry at once, and a later settle changes nothing and writes nothing',
    'index': "an unknown index is retry with no call, and the saved index is the one the key service is called with",
    'action': 'trigger and reset each do their own action and keep their own unavailable line',
}

M = [
 # ---- the key service is looked up at call time
 ('getter: a missing key service is confirmed', R, "            return finish('retry');" + NL + "          }" + NL + "          loggedUnavailable[action] = false;",
  "            return finish('confirmed');" + NL + "          }" + NL + "          loggedUnavailable[action] = false;", [T]),
 # ---- the answers
 ('answer: the other answers are confirmed', R, "              finish('retry');" + NL + "            },", "              finish('confirmed');" + NL + "            },", [T]),
 ('answer: a rejection is confirmed', R, "            () => finish('retry'),", "            () => finish('confirmed'),", [T]),
 # ---- the group's exchange index (Kenning's decision 39)
 ('index: an unknown index is confirmed', R, "                log(`order group ${action}: the group's exchange index is not known`);" + NL + "              }" + NL + "              return finish('retry');", "                log(`order group ${action}: the group's exchange index is not known`);" + NL + "              }" + NL + "              return finish('confirmed');", [T]),
 ('index: the call names index 0, not the saved one', R, "caller.orderGroupCall(action, id, index as number, signal)", "caller.orderGroupCall(action, id, 0, signal)", [T]),
 # ---- an abort while pending
 ('pending: the abort is confirmed', R, "const onAbort = (): void => finish('retry');", "const onAbort = (): void => finish('confirmed');", [T]),
 # ---- trigger and reset
 ('action: trigger does the reset', R, "trigger: run('trigger')", "trigger: run('reset')", [T]),
 # ---- decision 52's 142a: the margin group goes to the margin call
 ('margin: the margin group goes to the event call', R, "pending = Promise.resolve(margin ? caller.marginGroupCall(action, id, signal) : caller.orderGroupCall(action, id, index as number, signal));", "pending = Promise.resolve(caller.orderGroupCall(action, id, index as number, signal));", [T]),
 ('margin: the margin group needs an exchange index', R, "          if (!margin) {", "          if (true) {", [T]),
 ('margin: every group is the margin group', R, "            margin = o.marginGroup !== undefined && o.marginGroup() === id;", "            margin = o.marginGroup !== undefined;", [T]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
