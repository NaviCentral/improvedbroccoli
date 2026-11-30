"""Mutation checks for the order gateway's lookup wiring and its resend, a guarded path (the order gateway, step 9d-i, KaDesk's decision 45 points 2 to 4): each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/gateway/gateway.ts as step 9d-i added to it (tests: gateway-resend.test.ts, the lookup driven through the gateway with its timers fired
by hand; gateway-send.test.ts too for `send`'s own lines). The rules are the file's header ("The lookup and the resend"), the comments
of `resend` and `checkAndCommit`, docs/order-entry.md ("As built (step 9d-i)") and KaDesk's decision 45 points 2 to 4. The checks themselves are in
mutate-gateway-checks.py, -send.py and -exposure.py. The place's audit rows and the order lookup's own rules have no script yet (docs/open-items.md).
What the entries aim at:
- the sets: `committedThisRun` (added before the commit is called, so a commit that failed counts), `sendBegan` (set when `send` starts, a dropped send included),
  `abandoned` (a commit that threw or was not answered `committed`), `resent` (set before the send), `unknownAt` (the time of the order's latest unknown outcome,
  a resend's included, and a clock that throws at it swallowed), `existsProved` (a create refused `order_already_exists`, a resend's too; said once an order:
  `existsSaid`) and `sendFinished` (in the `finally` of `send`, not before it);
- when the lookup is asked: `unknownOutcome` (the time kept, then `afterUnknown`), after an unknown outcome and after a refusal that does not prove nothing
  was placed (not after a placed order), after a throw after a commit, after a failed commit the store can't be read about, `lookUpOpen` awaited, `lookUp`, `stop`;
- the three handlers: `onFound` (the steps written, a resting order kept for `cancel` by the order ID Kalshi reported, and only a resting one), `onNeverSent`
  (ended `refused`, `not-sent`), `onAbsent` (`existsProved` kept and thrown on; the resend only when its send began this run, not resent already, the order
  `unknown`, within `RESEND_WITHIN_MS` of its commit, with the resend awaited and nothing ended after it; otherwise ended `refused`, `not-found`);
  `RESEND_WITHIN_MS` (60 s: tried at 30 s and 120 s);
- the resend: the checks run on the stored order's facts with the stored order as `resendOf`; a refusal, a step the tracker holds (a missing `holds` counts as held, and a
  `holds` that throws) and the minute passing during the checks each hand the order back by a throw and end nothing; `resend` sends with `resending` set and writes the
  audit row (`placed` with the code `resend`, the market and the key; `not-placed` with Kalshi's code; `unknown`);
- the four differences of a resend in `checkAndCommit`: the stored order left out of the orders in flight (`exclude`, passed to the exposure check and compared by
  key), the stored cost and fee kept, the day's cost not adding the order again, the identical-order rule skipped and the order not joining `recent`, the stored
  facts committed again with the stored time and the store's answer `repeat` required (anything else, or a throw, refuses `store-failed`), the stored key sent;
- `lookUpOpen`, `lookUp` and `stop` handing on to the lookup, and the lookup's dependencies as the gateway wires them (`committedThisRun`, `abandoned`, `sendFinished`,
  `notBefore`, `holds`, the clock, the timers);
- the stand-ins without the historical reads: every read fails, so the lookup settles nothing (an empty answer would let it end a live order as not found);
- step 9e-i, in its own section at the end of the list (test: gateway-close.test.ts; docs/order-entry.md, "As built (step 9e-i)"): a stored immediate close
  (`immediateClose`) resent as a close, and a stored resting order resent as a resting one. The close's own checks on that
  resend (the slippage limit at check 11, `judgeClose`, the trip) are the same code a new close faces: mutate-gateway-checks.py and its siblings.
  Nothing asks on a resend or on any order (fluffyfiesta's decision 15, cut 2: no native confirmation).
- fluffyfiesta's decision 15 cut 4 (post-only as a toggle; test: gateway-post-only.test.ts): a stored resting order is resent post-only unless this run's memory
  (`notPostOnlyKeys`) holds it as sent without.

Not entries, on purpose (no test could see a difference, or each of two guards covers the other):
- `abandoned.has(orderKey)` at the head of `sendOnce`, and its `afterUnknown`: `place` never sends a key whose commit was refused, so the branch is not reached;
- `committedThisRun.add(key)` in a resend's commit: a resend follows a send, which follows this run's commit, so the key is in the set already;
- the `sendFinished.add` in `place`'s catch and in `resend`'s catch: `send`'s `finally` has added it already when the throw came out of `send`;
- the `try`/`catch` of `afterUnknown`, of `lookUpOpen` and of `stop`, and `!stopped` in `onAbsent`: the lookup never throws, and a stopped lookup does not call its handlers;
- the `catch` on `await mine` in `resend`: a throw there is a refusal that throws on, and the handler's throw is the same result and line;
- the order of `unknownAt.set` and `afterUnknown` in `unknownOutcome`: the lookup's pass is 2 s on;
- `maxCost`, `immediateClose`, `source`, `subaccount`, `eventTicker` and `localDate` of the resend's commit read from the stored order: the values computed for it are equal;
- the refusal word of a resend's checks that answer neither a request nor a refusal (`fundingRefusalReason('funding-short')`, as `place` refuses a second move): the
  only such answer, `fund`, can't come for a resend (funding is for a new resting order only), and any word throws the order back the same way;
- the lines' wording, which no entry here aims at.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
- `existsSaid` (the "exists" line said once an order): how often a line repeats (KaDesk's decision 44's lean rule).
- the historical-orders stand-in answering empty: whenever either historical read is missing, the cutoff's stand-in fails first, so the
  lookup never reaches the orders' stand-in.
- the resend's cost and fee computed again instead of taken from the stored order: its commit takes the stored facts directly, and the
  figures it computes feed only the day's-cost check, which for a resend never adds them (checked by hand in a worktree, 2026-11-19).

Cut to the money path by Kenning's decision 22: 6 entries, one per rule that guards money. The take order (Kenning's decision 46) adds one, at the end: a take of unknown
outcome is never resent, the lookup ends it as not placed (the stored order has `immediateClose: false`, so a resend would rebuild it as a resting post-only bid):
7 entries. fluffyfiesta's decision 15 cut 4 (post-only as a toggle) added one: every resend sent without post-only (a post-only order resent so, crossing the book,
would fill at once by mistake): 8 entries. The set's filling at the commit (`notPostOnlyKeys.add`) has none: taken away, an order sent without post-only
is resent post-only, the side that fails closed.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
G = 'packages/core/src/gateway/gateway.ts'
T = 'packages/core/src/gateway/gateway-resend.test.ts'
TT = 'packages/core/src/gateway/gateway-take.test.ts'  # Kenning's decision 46: the take order
TPO = 'packages/core/src/gateway/gateway-post-only.test.ts'  # fluffyfiesta's decision 15 cut 4: post-only as a toggle


def L(*lines):
    """The lines joined with a line break."""
    return NL.join(lines)


UNKNOWN_SET = "      unknownAt.set(orderKey, now());"


EXISTS_IF = "      if (existsProved.has(key)) {"
ABSENT_IF_HEAD = "      if (sendBegan.has(key) && "

# step 9e-i: the call's first argument, the stored order's facts with the close from the stored order, `closingOnly` and (fluffyfiesta's decision 15 cut 4) `postOnly`
# from this run's memory, one a line, then `order`
RESEND_FACTS = L(
    "            {",
    "              ticker: order.ticker,",
    "              bookSide: order.bookSide,",
    "              yesPrice: order.yesPrice,",
    "              count: order.count,",
    "              close: order.immediateClose === true,",
    "              closingOnly: closingOnlyKeys.has(key),",
    "              postOnly: !notPostOnlyKeys.has(key),",
    "            },",
)
RESEND_REFUSED = "      throw new Error('resend refused');"
HELD_IF = "    if (held) {"


M = [
 # survivor? a store that answers something other than committed to a new order is not stood in for by the lookup's tests
 # survivor? no test leaves an order whose create a 5xx refused absent from Kalshi's lists
 # ---- the handlers: not on Kalshi
 ('absent: an order Kalshi said exists is not kept', G, EXISTS_IF, "      if (false) {", [T]),
 ('absent: an order is resent although its send never began', G, ABSENT_IF_HEAD, "      if (", [T]),
 ('absent: an order already resent is resent again', G, "!resent.has(key) && ", "", [T]),
 ('absent: an order is resent past the minute', G, "now() - order.committedAtMs <= RESEND_WITHIN_MS && ", "", [T]),
 # survivor? every order's state moves in the tests with its commit's time, so the minute reads the same from either
 # ---- the resend
 # survivor? no test runs a resend's checks beside another intent's
 # survivor? the same
 ('resend: a refusal by the checks is not handed back (the lookup takes the order as settled)', G, RESEND_REFUSED, "      return;", [T]),
 ('resend: a step the tracker holds is not looked at before the send', G, HELD_IF, "    if (false) {", [T]),
 # ---- Kenning's decision 46: a take is never resent (a stored take would be rebuilt as a resting post-only order; test: gateway-take.test.ts)
 ('absent: a take is resent', G, "      if (takeKeys.has(key)) {", "      if (false) {", [TT]),
 # ---- fluffyfiesta's decision 15 cut 4: a resend is post-only unless this run sent the order without (a post-only order resent without it, crossing, would fill at once)
 ('resend: every resend goes without post-only', G, RESEND_FACTS,
  RESEND_FACTS.replace("postOnly: !notPostOnlyKeys.has(key),", "postOnly: false,"), [TPO]),
]

GROUPS = {
    'absent': "`onAbsent`: an order Kalshi said exists is kept; resent once only when its send began, it is unknown and within the minute; otherwise ended refused, not-found",
    'resend': "the resend: the stored order's facts through the checks (post-only unless this run sent it without), a refusal, the tracker's step or the minute passing handed back by a throw and ending nothing, the send marked a resend, `RESEND_WITHIN_MS`",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
