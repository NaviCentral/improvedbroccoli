"""Mutation checks for the order gateway after its checks, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/gateway/gateway.ts from the commit's result on (tests: gateway-send.test.ts, and gateway-checks.test.ts where it also covers the
change). The rules are the file's header and docs/order-entry.md, "The gateway" and "As built (step 9a)". The checks themselves (`readIntent`, `within`,
`checkAndCommit` up to the commit and the push to `recent`) are in mutate-gateway-checks.py. What the entries aim at:
- the create request built after the commit: each field (ticker, book side, yes price, count, good-till-cancelled, post-only as the checks worked it
  out (fluffyfiesta's decision 15 cut 4: never dropped by the request itself), not reduce-only, `cancel_order_on_pause`, the client order ID, the order group), and the
  group handed on to the send;
- `settleFailedCommit` and `COMMIT_LOOKUP_MS`: the lookup is awaited, once, by the key, with the 5 s deadline; a held order ends `refused` with `not-sent`, with
  its line; one not held writes nothing; a lookup that rejects, throws or times out leaves a line and writes nothing;
- `send`: the `mayStillSend` test (the stop flag, the latch only when exactly false, the trading account read again and still the request's (step 12b), the group of the order's own exchange index still the order's (Kenning's decision 39), asked each time; the error alarm's and
  the trading lock's terms in it are in mutate-gateway-stops.py, and stay in the passages here as they stand; the owner's production-orders setting looked at
  again right before the send, `productionStillAllowed()`, is here, with two entries, test: gateway-production-setting.test.ts), a create that rejects or
  throws is `unknown`, the `sent` map (placed outcomes only, by the order key, the order ID and the market), the steps written for each outcome at the
  core's clock;
- the outcomes: `placed` (result, line), a refusal (the group codes told to the keeper with the group, `provesNothingPlaced` deciding `not-placed` against
  `unknown`, each result with its code and its line), an unknown outcome, never resent;
- `record`: an empty batch is not handed on, and a tracker that throws costs a line and nothing else;
- `refuse` and the logging: the line, the result, and a log that throws harms nothing;
- `place`: the malformed test, the stopped test (at the call, and at the turn), the turn (one intent's checks and commit at a time, a refusal or a throw not
  blocking the next, the send outside the turn), the catch after the create giving `unknown` with the order key, never `refused` after a commit;
- `cancel`: the stopped test, a key that is not a string, the store's order ID and market against this run's send's, another source's order, ended
  orders, an order with no order ID, a store that can't be read, `cancel-asked` written first, the cancel's arguments, `canceled` only when confirmed, the
  lines;
- `stop`: the flag;
- step 9e-i's immediate close, in its own section at the end of the list (test: gateway-close.test.ts; KaDesk\'s decision 46 point 2, docs/order-entry.md, "As built (step 9e-i)"):
  a close's request (immediate-or-cancel, not post-only, reduce-only, no `cancel_order_on_pause`, no `orderGroupId` key), `sendOnce` telling a close by
  the kind the checks hand `send`, `mayStillSend`'s group term for a close (not tripped, no group to equal) and the keeper told of a refusal only when the order carried a group.
  The close's other terms of `mayStillSend` (stop, latch, alarm, lock) are the same lines a resting order has: the entries above change both.
- the take order (Kenning's decision 46), at the end of the list (test: gateway-take.test.ts): its request goes immediate-or-cancel, never post-only. Its price (exactly the
  intent's price, its slippage limit), `reduce_only` (only against a held position on the other side), its group, and `sendOnce` telling it from a close (the kind handed to `send`) are
  asserted by that file's tests but have no entries of their own (the 300 cap, Kenning's decision 22); its slippage limit at check 11, caps, identical rule and group pick are the
  shared lines' entries, whose test lists name gateway-take.test.ts.

Not entries, on purpose (no test could see a difference, or each of two guards covers the other):
- `ticker === undefined` in `cancel`'s guard: a store order always has its market, and this run's sends always record one, so an order ID never comes without a market;
- `if (stopped) return refuse('stopped');` in `place`, alone: the turn's own test of `stopped` returns the same result and line without any check (the two
  together are an entry);
- the `.catch(() => refuse('store-failed'))` on `place` in the returned object (and the rejection inside `refuse`'s caller it is for): nothing in `place`
  can reject (the log is guarded, `readIntent` never throws, the send's throws are caught), so no stand-in reaches it; the same for the catch after
  `await mine` becoming a rethrow, which the outer catch turns back into the same refusal and line;
- `storeRead &&` in the guard of `cancel`, and `held !== undefined` read alone with it: a store that can't be read leaves `held` undefined, so the guard is
  false either way;
- `sent.set` for an outcome that isn't `placed` (a refusal or an unknown one carries no order ID): `orderId` would be undefined and the cancel would answer
  `not-accepted` as it does with no entry;
- the order of `record(...)` and `o.groups.onOrderRefused(...)` in `send`, and of `sent.set` and `record(...)`: nothing observes it;
- `String(...)` around `outcome.code` in `send`: the code is a string already;
- the text of the `Error` thrown inside `settleFailedCommit` to reach its catch, and the comments;
- the `READ_DEADLINE_MS` and `within` defaults: the checks' script covers them;
- `groupId !== undefined &&` in a resting order's term of `mayStillSend`: a resting order's request always carries a group (check 4 refuses one without), so
  `groupId` is never undefined there and the keepers' group for the order's index equal to it is the same test;
- the close's placed and resent log lines (their wording).

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.

Cut to the money path by Kenning's decision 22: 12 entries, one per rule that guards money; the take order (Kenning's decision 46) added one. fluffyfiesta's decision 15's cuts 3
and 2 (fluffyfiesta's decision 28): nothing asks, so `place` runs each intent through one turn with no second pass and no approval; 'turn: the intents do not wait for each
other' is re-anchored on that turn's line: 13 entries. fluffyfiesta's decision 15 cut 4 (post-only as a toggle) added one: a resting request never post-only (its
`postOnly` from the checks sent as `false`), which would let a crossing order fill at once by mistake (tests: gateway-post-only.test.ts,
gateway-send.test.ts): 14 entries.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
R = 'packages/core/src/gateway/gateway.ts'
T = 'packages/core/src/gateway/gateway-send.test.ts'
C = 'packages/core/src/gateway/gateway-checks.test.ts'
TT = 'packages/core/src/gateway/gateway-take.test.ts'  # Kenning's decision 46: the take order
TS = 'packages/core/src/gateway/gateway-production-setting.test.ts'  # step 11b: the owner's setting
TPO = 'packages/core/src/gateway/gateway-post-only.test.ts'  # fluffyfiesta's decision 15 cut 4: post-only as a toggle


def L(*lines):
    """The lines joined with a line break (a last '' makes the passage end with one)."""
    return NL.join(lines)


# step 9e-i: the test has a close's term (the group not tripped) and a resting order's (a group, and still the order's), over six lines
MAY_GROUP = "(close ? !groupTripped() : groupId !== undefined && exchangeIndex !== undefined && groupOf(exchangeIndex) === groupId)"
STOP_LINE = "          !stopped &&"
LATCH_LINE = "          o.latch.isLatched() === false &&"
ALARM_LINE = "          !alarmOn() &&"
LOCK_LINE = "          !lockSet() &&"
PROD_LINE = "          productionStillAllowed() &&"  # step 11b: the owner's setting again right before the send (production only)
ACCT_LINE = "          tradingAccount() === request.subaccount &&"  # step 12b: the trading account again right before the send (a throw is no)
GROUP_LINE = "          " + MAY_GROUP + ","
REQ_TAIL = L("        yesPrice,", "        count,", "        timeInForce: 'good_till_canceled',")
# a resting order's request: post-only as the checks worked it out (fluffyfiesta's decision 15 cut 4), between the time in force and reduce-only
REQ_POST = L("        timeInForce: 'good_till_canceled',", "        postOnly,", "        reduceOnly: false,")
TURN_LINE = "      const mine = turn.then(() => (stopped ? ({ refused: 'stopped' } as const) : checkAndCommit(subject)));"

GROUPS = {
    'request': "the create request built after the commit: each field as committed, post-only as the checks worked it out, good till cancelled, with the order group",
    'send': "mayStillSend (stop, latch fail-closed, the same group, asked each time), a create that fails is unknown, the sent map, the steps written",
    'outcome': "placed, not-placed (decided by provesNothingPlaced) and unknown, each with its result and its line; an order is never resent",
    'place': "malformed, stopped (at the call and at the turn), a checks refusal returned, unknown after a throw, never refused after a commit",
    'turn': "one intent's checks and commit at a time, a refusal or a throw not blocking the next, the send outside the turn",
}

M = [
 # ---- the create request
 ('request: the order carries no order group', R, "{ orderGroupId: groupId }", "{ orderGroupId: undefined }", [T]),
 ('request: the book side is the other one', R,
  L("        bookSide,", "        yesPrice,", "        count,", "        timeInForce: 'good_till_canceled',"),
  L("        bookSide: bookSide === 'bid' ? 'ask' : 'bid',", "        yesPrice,", "        count,", "        timeInForce: 'good_till_canceled',"), [T]),
 # the request builder has only the converted yes price now (the intent's own price is converted in `place`'s call to the checks), so the typed price is put in there
 ('request: the yes price is its complement', R, REQ_TAIL,
  L("        yesPrice: 10000 - yesPrice,", "        count,", "        timeInForce: 'good_till_canceled',"), [T]),
 ('request: the count is doubled', R, REQ_TAIL,
  L("        yesPrice,", "        count: count * 2,", "        timeInForce: 'good_till_canceled',"), [T]),
 # fluffyfiesta's decision 15 cut 4: a post-only order (absent or true) would go without post-only, so one that crosses would fill at once by mistake
 ('request: a resting order is never post-only', R, REQ_POST, REQ_POST.replace("        postOnly,", "        postOnly: false,"), [TPO, T]),
 # ---- the send: mayStillSend, a failed create, the sent map and the steps
 ('send: mayStillSend ignores stop', R, L(STOP_LINE, LATCH_LINE), LATCH_LINE, [T]),
 ('send: mayStillSend lets any latch answer but true go', R, LATCH_LINE, "          o.latch.isLatched() !== true &&", [T]),
 ('send: mayStillSend ignores the group', R, GROUP_LINE, "          (close ? !groupTripped() : true),", [T]),
 # step 12b: the trading account is looked at again right before the send (gateway-send.test.ts: the account changes after the commit)
 ('send: mayStillSend does not look at the trading account again', R, ACCT_LINE + NL, "", [T]),
 # step 11b (KaDesk's decision 51): the owner's setting is looked at again right before the send (gateway-production-setting.test.ts)
 ('send: mayStillSend does not look at the owner\'s setting again', R, PROD_LINE + NL, "", [TS]),
 # ---- the outcomes
 ('outcome: every refusal proves nothing was placed', R, "if (provesNothingPlaced(outcome.status, code)) {", "if (true) {", [T]),
 ('turn: the intents do not wait for each other', R, TURN_LINE, TURN_LINE.replace("turn.then(", "Promise.resolve().then("), [T, C]),
 ('place: a committed order is sent twice', R, "      return await send(checked.request, checked.groupId, checked.exchangeIndex, checked.kind);", L("      await send(checked.request, checked.groupId, checked.exchangeIndex, checked.kind);", "      return await send(checked.request, checked.groupId, checked.exchangeIndex, checked.kind);"), [T]),
 # ---- Kenning's decision 46: the take's request (immediate-or-cancel at the intent's price, its limit; test: gateway-take.test.ts). Its price, its `reduce_only` and its group are asserted by the same
 # tests, and check 11's slippage limit, the caps and the identical rule are the shared lines' entries (their test lists name gateway-take.test.ts).
 ('request: a take is sent resting (good-till-cancelled, post-only)', R,
  L("          timeInForce: 'immediate_or_cancel',", "          postOnly: false,", "          reduceOnly: takeReduceOnly,"),
  L("          timeInForce: 'good_till_canceled',", "          postOnly: true,", "          reduceOnly: takeReduceOnly,"), [TT]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
