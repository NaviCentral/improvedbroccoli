"""Mutation checks for the order gateway's checks, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/gateway/gateway.ts up to and including the commit: the constants `PER_ORDER_CAP`, `DAILY_CAP`, `IDENTICAL_WINDOW_MS` and
`READ_DEADLINE_MS`, `readIntent`, the `within` deadline helper, and `checkAndCommit` as far as the commit call and the push to `recent` (test:
gateway-checks.test.ts; gateway-send.test.ts too where an entry touches what it tests, the stop before the commit). The exposure check between `orders-not-checked` and the fee read (`exposureCheck`, `restingOrders`, `positionsOf`) and `portfolioBehind`, with the
`positions-behind` look it makes between the day's orders and the stop right before the commit, are in mutate-gateway-exposure.py; here the second look's
other lines are aimed at with that line as their neighbour. `settleFailedCommit`, the send,
`place`'s turn, `cancel` and `stop` are in mutate-gateway-send.py. The live-feed guard's private half is the helper `privateFeedGuard` (step 9c-ii:
`private-feed-down` from its `privateLive() !== true` test, then its silence test), called at check 8 and again in the second look: the two `feed:`
entries change the helper, so both looks, while the order and `recheck:` entries move or weaken one call. The silence test (`private-feed-stale`,
`heardLately`), the book's guard (`bookGuard`, check 8 and again at 11) and check 11 (a take's or a close's slippage limit, `judgeSlippage`; a resting order has no band since fluffyfiesta's decision 15, cut 3) are mutate-gateway-book.py's. The rules are the file's header and docs/order-entry.md, "The gateway". What the
entries aim at:
- the checks, each with its reason: simulated, production-off, latched, no-order-group, private-feed-down, market-unreadable, market-not-active, off-grid,
  per-order-cap, orders-not-checked, unpriced, store-failed, daily-cap, identical;
- the order of the checks (a refusal names the first that failed) and of the second look (the trading lock, check 3 and its place in the second look, is
  mutate-gateway-stops.py's; here it only travels with the latch and the alarm when the group moves);
- the fail-closed tests (`!== false` for the latch and the environment, `!== true` for the feed (in the helper) and the day's orders, a group that is a string and not empty);
- the market read: its ticker, its object, its status, its event ticker; the price on the wire (the YES price of a NO order) judged on the tick grid, with
  `Array.isArray` on the bands (bands that are not a list are unknown bands);
- the per-order cap (`>`), the fee read and the cost and fee arithmetic's inputs, the day's cost (the local date, `latest > today`, a day's cost that is
  not a non-negative safe integer) and the daily cap (`>`, the fee counted);
- the identical rule: the window's time (taken at the check, `-`, the 5 s edge), each field compared, the time recorded after the commit, a refused commit
  not counted;
- the rechecks right before the commit (the latch, the owner's setting (step 11b), the group, the feed, the day's orders, the stop), each with its fail-closed test and its place in the order;
- every field of the commit's input;
- the reads' deadlines (each read's timer, its 20 s, its clearing on an answer, a rejection and a throw at once, a late answer ignored, a timer that cannot
  be set or cleared) and each read's refusal;
- step 9e-i's immediate close, in its own section at the end of the list (test: gateway-close.test.ts; KaDesk\'s decision 46 point 2 and its review amendments, docs/order-entry.md,
  "As built (step 9e-i)"): `close` in `readIntent` (absent or a boolean, only `true` counts, handed on to the checks; there is no `extraPress` since fluffyfiesta's decision 15, cut 1), check 4 for a close
  (`groupTripped`: absent, a throw or anything but a plain false is tripped; no group needed; the resting branch unchanged), the per-order cap skipped for a close only,
  the day (a close reads the date but not the day's cost, and no daily cap), the identical-order rule skipped for a close and a close not kept in `recent`, the trip's
  second look right before the commit, and the commit's `immediateClose`. The close's other checks (`judgeClose`, the slippage limit at check 11, check 13's
  `would-cross`) are in mutate-gateway-exposure.py, mutate-gateway-book.py and mutate-flip-guard.py;
- Kenning's decision 39's order group per exchange index, in its own section at the very end (test: gateway-exchange-index.test.ts): check 4's early `hasGroup` refusal, and step 9's pick: a resting order is
  refused `no-order-group` unless the market says its index (`exchangeIndexGiven`), and it carries the group of that index (`groupOf(exchangeIndex)`), refused when that is not a non-empty string; an immediate close is not judged by it, and its place
  after the market's status and before the grid;
- fluffyfiesta's decision 29 point 1 (a move by Kalshi's amend; tests: gateway-amend-money.test.ts and gateway-amend-outcomes.test.ts), in its own section at the very end: the
  amended row awaited before the amend is sent, the move's raise counted against the daily cap, an unknown move holding the order unmoved for the run,
  and (fluffyfiesta's decision 30) a move that carries a side refused, never read as a YES price (the move's other checks are the ones a new resting order faces,
  each with its entry above; its unit tests pin the rest);
- fluffyfiesta's decision 15 cut 4 (post-only as a toggle; test: gateway-post-only.test.ts): an absent `postOnly` is post-only, decided in `place`'s subject, and
  `readIntent` refuses any `postOnly` on a closing-only put-back, which is always post-only (check 13's `postOnly &&` is mutate-gateway-book.py's, the
  request's -send.py's, the resend's -resend.py's).

Not entries, on purpose (no test could see a difference, or each of two guards covers the other):
- `t.unref?.()` in the default timer: the timer is cleared once the read answers, so it keeps no test's process alive;
- `if (done) return false;` in `within`'s `finish`: a second close finds the promise settled, so only a second clear of the timer differs;
- `within`'s timer resolving without closing the read: a late answer then finds the promise settled, so only a second clear of a fired timer differs;
- the catch around `maxOrderCost` and `maxOrderFee` answering another reason: they throw only on a price or count the intent's checks have refused already;
- `?.` in `productionSettingOn`, removed on its own: the `catch` turns the resulting TypeError into off, which is what an absent setting gives (the absent case is covered by
  'setting: no setting is on'; the `catch` returning true is an entry; test: gateway-production-setting.test.ts);
- `Array.isArray(v)` in `readIntent`: an array has none of the fields, so it is refused as malformed anyway;
- `typeof price !== 'number' ||` and `typeof count !== 'number' ||`: `Number.isSafeInteger` of a non-number is false;
- `typeof a === 'number' &&` in `tradingAccount`: `Number.isInteger` of a non-number is false;
- the resend's commit carrying `resendOf.subaccount` in place of `account`: the two are equal there (a resend of another account is refused above it);
- `market === TIMED_OUT ||` in the market guard: a symbol is not an `object`, so the next test refuses it with the same reason;
- `fee === TIMED_OUT ||` and `|| fee === undefined` in the fee read: reading `largestSince` of a symbol or of undefined throws, and the catch gives the same
  (`unpriced`); the catch's `multiplier = undefined;` and the `multiplier === undefined` return after it: it is undefined already, and the arithmetic
  below would throw into `unpriced`;
- `latest === TIMED_OUT` and `day === TIMED_OUT` returns: comparing a symbol with a string throws, and `Number.isSafeInteger` of a symbol is false, both
  into the same `store-failed` (changing the reason is an entry);
- `latest !== undefined &&` in the date: `undefined > today` is false; `latest >= today` in place of `>`: the same date either way;
- `: null` in place of `: []` for the bands that are not a list: `priceValidity` takes both as unknown bands;
- `Array.isArray(v)` in the intent and `r.count === count` in the identical rule: the per-order cap lets only one count through;
- the `while` that drops old orders from `recent` and `r.atMs > since` (`>=` too, and `<` in the loop's `<=`), each alone: the other does the same work (the two
  removed together are an entry);
- `maxOrderFee(..., count)` and `maxOrderCost(..., count)` with another count: the cap has made it 100;
- `resolve(TIMED_OUT)` in the timer as `reject(...)`, and `reject(err)` as `resolve(TIMED_OUT)`: every caller maps a timeout and a rejection to the same
  refusal;
- `hasT = true;` placed before `setTimer`: the clear of an undefined timer does nothing;
- `subject.postOnly !== false` in `checkAndCommit` as `=== true`: `place`'s subject and the resend's both hand it a boolean, so the two read the same
  (the line that decides an absent `postOnly`, in `place`'s subject, is the entry);

Cut to the money path by Kenning's decision 22: 43 entries, one per rule that guards money; three more went for the 300-entry cap, each the removal of a check whose weakened form on the same line stays (a test that
catches the weakened form fails on the removal too): the simulated test (the `=== true` entry stays), the active-status test (the `closed` only entry stays) and the feed test (the `=== false` entry stays): 40 entries. Kenning's decision 39 trimmed what the same tests caught through another entry on the same rule: the setting's absent case,
the per-order cap's removal and the exchange-index check's removal; the two group entries and the commit's cost and fee are one entry each.

The take order (Kenning's decision 46) needed entries in other scripts (mutate-gateway-resend.py and -send.py) and cut two here, each the removal of a check whose weakened form stays
(a test that catches the weakened form expects the refusal, and fails on the removal too): 'env: an environment that is not allowed is not refused', kept by 'env: the setting
is passed as on whatever it is' (and the environment half of `ordersAllowedIn` by mutate-production.py's 'env: an unknown environment is allowed'), and 'cost: no cap on the
day', kept by 'cost: the fee is not counted against the cap' and 'cost: the cost is not counted against the cap'. The take's tests (gateway-take.test.ts) are added to the lists of
the entries on the shared lines it passes through: the per-order cap, the identical rule and the group of the market's index here, and check 11 (now the slippage limit) in
mutate-gateway-book.py.

Kenning's decision 55 (the page's setting requests, mutate-setting-requests.py) cut one more here, to hold the 300-entry cap: 'latch: the latch is not looked at first', the removal of the first look, kept by 'latch: only a true latch is refused' on the same line (a test that catches the weakened form fails on the removal too).

fluffyfiesta's decision 15's cuts 3 and 2 (fluffyfiesta's decision 28): no extra press, no native confirmation and no band for a resting order, so the order's subject carries no
`noConfirmation`; 'grid: the wire price is the typed price for a NO order' and 'cost: the cost is of the typed price' are re-anchored on the subject as it
stands, changing what they changed, and none goes: 37 entries.

fluffyfiesta's decision 15 cut 4 (post-only as a toggle): the subject carries `postOnly`, and the two entries on it are re-anchored, changing what they changed; it
added two, each of which would let an order fill at once by mistake: an absent `postOnly` counted as off (a crossing order), and a closing-only
put-back allowed `postOnly: false` (`closingOnly === true` dropped from `readIntent`'s rule): 39 entries.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
R = 'packages/core/src/gateway/gateway.ts'
T = 'packages/core/src/gateway/gateway-checks.test.ts'
TS = 'packages/core/src/gateway/gateway-production-setting.test.ts'  # step 11b: check 1 with the owner's setting
TC = 'packages/core/src/gateway/gateway-close.test.ts'  # step 9e-i: the immediate close
TT = 'packages/core/src/gateway/gateway-take.test.ts'  # Kenning's decision 46: the take order
TX = 'packages/core/src/gateway/gateway-exchange-index.test.ts'  # Kenning's decision 39: one order group per exchange index
TCP = 'packages/core/src/gateway/gateway-cap-production.test.ts'
TPO = 'packages/core/src/gateway/gateway-post-only.test.ts'  # fluffyfiesta's decision 15 cut 4: post-only as a toggle
TMM = 'packages/core/src/gateway/gateway-amend-money.test.ts'  # fluffyfiesta's decision 29 point 1: a move's amended row and its day's cost
TMO = 'packages/core/src/gateway/gateway-amend-outcomes.test.ts'  # fluffyfiesta's decision 29 point 1: a move's outcomes


def L(*lines):
    """The lines joined with a line break (a last '' makes the passage end with one)."""
    return NL.join(lines)


def X(before, old, new):
    """A change to `old` where it follows `before` (the passage must be found once with its neighbour)."""
    return sub((before + old, before + new))


# the checks, one line each, as they stand in checkAndCommit (four spaces in)
I = '    '
SIMULATED = "if (o.synthetic !== false) return { refused: 'simulated' };"
PRODOFF = "if (!ordersAllowedIn(o.environment, productionSettingOn())) return { refused: 'production-off' };"
# step 11b: the same test again right before the commit and in `mayStillSend` (the latter's entries are in mutate-gateway-send.py), through one helper
PROD_AGAIN = "if (!productionStillAllowed()) return { refused: 'production-off' };"
# step 11b (KaDesk's decision 51): the owner's setting, read fresh by this helper at each order; fail closed (only exactly `true` is on)
SETTING_ON = "return (o.productionOrdersOn?.() as unknown) === true;"
LATCH = "if (o.latch.isLatched() !== false) return { refused: 'latched' };"
GROUP_TEST = "return typeof id === 'string' && id !== '' ? id : undefined;"  # `groupOf`, the pick's read of a group (Kenning's decision 39): fail closed, a non-empty string only
GROUP_NONE = "      if (groupId === undefined) return { refused: 'no-order-group' };\n"  # step 9: an index with no usable group is refused
FEED_TEST = "if (o.privateLive() !== true) return 'private-feed-down';"  # inside `privateFeedGuard`, which both looks call
# the two calls of `privateFeedGuard` (step 9c-ii), as they stand in checkAndCommit (the first line without its indent, the second with it)
FEED2 = "const privateAgain = privateFeedGuard();\n    if (privateAgain !== undefined) return { refused: privateAgain };"
STATUS = "if (market.status !== 'active') return { refused: 'market-not-active' };"
# `place` hands `checkAndCommit` the order's market, book side, wire price and count (step 9d-i): where an entry needs the price as the owner typed it,
# the call carries it too (`typed`), and the entry reads it from the subject
# `place` builds the order's `subject` once (each turn hands it to `checkAndCommit`), with the close, the closing-only flag and the take
SUBJ_HEAD = "    const subject = {\n      ticker: intent.ticker,\n      ...toBookOrder(intent),\n"
# and post-only unless the intent said exactly `false` (fluffyfiesta's decision 15 cut 4: the one line that decides it; `checkAndCommit` reads a boolean)
SUBJ_POST = "      postOnly: intent.postOnly !== false,\n"
# `readIntent`: any `postOnly` with a close, a take or a closing-only put-back is malformed (fluffyfiesta's decision 15 cut 4)
POST_COMBO = "  if (postOnly !== undefined && (close === true || take === true || closingOnly === true)) return undefined;"
# the subject's passage ends at the take: the comment and `postOnly` after it (fluffyfiesta's decision 15 cut 4) stay out of the two entries on it
SUBJ_TAIL = "      count: intent.count,\n      close: intent.close === true,\n      closingOnly: intent.closingOnly === true,\n      take: intent.take === true,\n"
CALL = SUBJ_HEAD + SUBJ_TAIL
CALL_TYPED = SUBJ_HEAD + "      typed: intent.price,\n" + SUBJ_TAIL
CALL_WIRE_TYPED = SUBJ_HEAD + "      yesPrice: intent.price,\n" + SUBJ_TAIL
CAP = "if (!close && count > (lifted ? LIFTED_PER_ORDER_CAP : PER_ORDER_CAP)) return { refused: 'per-order-cap' };"  # an immediate close skips it (step 9e-i); while the caps are lifted it is 100 contracts (step 13b, KaDesk's decision 61)
TYPED = "(subject as unknown as { typed: number }).typed"
COMMIT_REFUSAL = "    if (committed !== 'committed') {\n      abandoned.add(orderKey);\n      return { refused: 'store-failed' };\n    }\n"
ORD = "if (o.ordersChecked() !== true || o.ledger.isReady() !== true) return { refused: 'orders-not-checked' };"
GROUP2 = "if (exchangeIndex === undefined || groupOf(exchangeIndex) !== groupId) return { refused: 'no-order-group' };"
# step 9e-i: the group's looks have a branch for an immediate close (`group-tripped`); the entries aim at the resting order's branch (the else)
G2L = I + "} else " + GROUP2  # the second look's line for a resting order: the whole look is the three lines GRP2
GRP2 = L(I + "if (close) {", I + "  if (groupTripped()) return { refused: 'group-tripped' };", G2L)
PORT = "if (portfolioBehind(exposure.asOfMs)) return { refused: 'positions-behind' };"

I3 = '      '  # the day's cap sits inside `if (!close) {`


def DAY(total="maxCost + maxFee", cmp=">", cap="DAILY_CAP"):
    """The daily cap's two lines: what the order adds (a resend (step 9d-i) nothing, the stored order being in the day's cost already; a move
    (fluffyfiesta's decision 29 point 1) its raise; a new order its cost and fee, `total`, which the entries change), then the comparison."""
    return ("const adds = resendOf !== undefined ? 0 : amendOf !== undefined ? maxCost - amendOf.held.countedCost + (maxFee - amendOf.held.countedFee) : " + total + ";\n"
            + I3 + "if (!lifted && spent + adds " + cmp + " " + cap + ") return { refused: 'daily-cap' };")


DAILY = DAY()
# a move's last check at 10 (fluffyfiesta's decision 29 point 1): the line before the first look at the day's orders, with the move's block's closing brace between them
NO_CHANGE = "      if (count === amendNow.remainingCount && yesPrice === amendNow.yesPrice) return { refused: 'no-change' };"

# step 12b: the trading account, read once right after the production lock's check (`tradingAccount`: an integer 0 to 63, else undefined)
C_LATCH1 = "    // 2. The latch (fail closed: anything but a plain false is latched), then the error alarm.\n"
C_SECOND = "    // The latch, the error alarm, the group, the private feed and the day's orders again, right before the commit: the reads above took time.\n"
# the first look at the day's orders, with its neighbours (the line above, and the line below)
# the second look
# the identical rule's whole block (check 12), for the entry that moves it

GROUPS = {
    'const': 'the constants hold their values: 1 contract, $10 a day in production (KaDesk\'s decision 54 point 2)',
    'env': 'a simulated run and an environment that is not allowed send no order, failing closed',
    'setting': 'the owner\'s production-orders setting, the switch for production orders (Kenning\'s decision 38): read fresh at each order, and only exactly true is on (absent, a throw or anything else is off)',
    'latch': 'the kill switch latch refuses everything but a plain false, at the first look',
    'group': 'a resting order needs a saved group on its market\'s index: a string that is not empty (check 4\'s early look, step 9\'s pick)',
    'feed': 'the private feed must be live: exactly true, in the guard\'s helper (so at both looks)',
    'cap': 'the per-order cap (`>`), the day\'s orders known (the order reconciler and the ledger ready), and where they come',
    'commit': 'the commit takes only a plain `committed`, and its input carries every field of the order',
    'cost': 'the order\'s maximum cost and fee, from the wire side and price, counted against the daily cap (`>`, the fee in)',
    'day': 'the day\'s cost of the local date (the latest date counted when later), a day\'s cost that is not a non-negative safe integer, and its refusals',
    'identical': 'the identical-order rule: the window, its edge, the time it is taken at, each field compared, and the cap coming first',
    'market': 'the fresh market read: its ticker, its object, `active`, its event ticker, and its refusal reasons',
    'postonly': 'post-only fails closed: only an intent\'s explicit false drops it, and never on a closing-only put-back (fluffyfiesta\'s decision 15 cut 4)',
    'grid': 'the wire price (the YES price of a NO order) must be on the tick grid, with bands that are a list, or the order is off-grid',
    'recheck': 'the latch, the owner\'s production-orders setting, the group, the private feed, the day\'s orders and the stop are looked at again right before the commit, fail closed and in order',
    'exindex': 'a resting order carries the group of its market\'s own exchange index, which the market must say; an immediate close, which carries no group, is not judged by it',
    'move': 'a move (fluffyfiesta\'s decision 29 point 1): its amended row awaited before the amend is sent, its raise counted against the daily cap, and an order whose move\'s outcome is unknown never moved again',
}

M = [
 # ---- the constants
 ('const: production\'s cap is $30 (KaDesk\'s decision 54 point 2 put it back at $10)', R, "export const DAILY_CAP = 10_000_000;", "export const DAILY_CAP = 30_000_000;", [T, TCP]),
 ('const: the per-order cap is two contracts', R, "export const PER_ORDER_CAP = 100;", "export const PER_ORDER_CAP = 200;", [T]),
 # ---- the environment
 ('env: a simulated run is refused only when it is exactly true', R, SIMULATED, "if (o.synthetic === true) return { refused: 'simulated' };", [T]),
 # step 11b (KaDesk's decision 51): the owner's setting, now the only switch (Kenning's decision 38; gateway-production-setting.test.ts)
 ('env: the setting is passed as on whatever it is', R, PRODOFF, "if (!ordersAllowedIn(o.environment, true)) return { refused: 'production-off' };", [TS]),
 ('setting: anything but a plain true is on', R, SETTING_ON, "return (o.productionOrdersOn?.() as unknown) !== false;", [TS]),
 ('setting: a setting that cannot be read is on', R, L(SETTING_ON, "    } catch {", "      return false;"), L(SETTING_ON, "    } catch {", "      return true;"), [TS]),
 ('setting: the setting is read once, not at each order', R, None, sub(("const productionSettingOn = (): boolean => {", "let settingSeen: boolean | undefined;\n  const productionSettingOn = (): boolean => {\n    if (settingSeen !== undefined) return settingSeen;"), (SETTING_ON, "settingSeen = (o.productionOrdersOn?.() as unknown) === true;\n      return settingSeen;")), [TS]),
 # ---- the latch (the first look)
 ('latch: only a true latch is refused', R, None, X(C_LATCH1, I + LATCH, I + "if (o.latch.isLatched() === true) return { refused: 'latched' };"), [T]),
 # ---- the group
 ('group: an index with no usable group is not refused (not a non-empty string, or none)', R, None, sub((GROUP_TEST, "return id !== undefined && id !== '' ? id : undefined;"), (GROUP_NONE, "")), [TX, T]),
 ('group: a resting order is refused early only when hasGroup is false (check 4: anything but a plain true, or a throw, refuses)', R, "      if (has !== true) return { refused: 'no-order-group' };\n", "", [TX]),
 # ---- the private feed (the first look)
 # the test sits in `privateFeedGuard`, which both looks call: each of these two entries changes both
 ('feed: only a feed that is false is refused (the guard, at both looks)', R, FEED_TEST, "if (o.privateLive() === false) return 'private-feed-down';", [T]),
 # ---- the market read
 ('market: a null market is read as one', R, "market === TIMED_OUT || typeof market !== 'object' || market === null ||", "market === TIMED_OUT || typeof market !== 'object' ||", [T]),
 ('market: a market of another ticker is taken', R, "market === TIMED_OUT || typeof market !== 'object' || market === null || market.ticker !== ticker", "market === TIMED_OUT || typeof market !== 'object' || market === null", [T]),
 ('market: only a closed market is refused', R, STATUS, "if (market.status === 'closed') return { refused: 'market-not-active' };", [T]),
 # ---- the grid
 # check 11's slippage limit (a take or a close) reads the bands too; these two aim at the grid check's own read
 ('grid: any list is valid bands when it is not a list', R, "priceValidity(yesPrice, Array.isArray(market.priceRanges) ? market.priceRanges : null)", "priceValidity(yesPrice, Array.isArray(market.priceRanges) ? market.priceRanges : [{ start: 0, end: 10000, step: 100 }])", [T]),
 ('grid: only a price that is invalid is refused', R, "!== 'valid') return { refused: 'off-grid' };", "=== 'invalid') return { refused: 'off-grid' };", [T]),
 ('grid: the wire price is the typed price for a NO order', R, CALL, CALL_WIRE_TYPED, [T]),
 # ---- post-only (fluffyfiesta's decision 15 cut 4): absent is post-only, so a crossing order is refused would-cross and never fills at once by mistake
 ('postonly: an absent postOnly counts as off', R, SUBJ_POST, SUBJ_POST.replace("!== false", "=== true"), [TPO]),
 # a closing-only put-back is always post-only: with the rule's closingOnly term gone, `postOnly: false` on one would send it without, so it could fill at once
 ('postonly: a closing-only put-back may say postOnly', R, POST_COMBO, POST_COMBO.replace(" || closingOnly === true))", "))"), [TPO]),
 # ---- the per-order cap and the day's orders known
 ('cap: an order of one contract is over the cap', R, CAP, CAP.replace("count > (", "count >= ("), [T, TT]),
 ('cap: orders not known is refused only when false', R, None, X(NO_CHANGE + "\n" + I + "}\n" + I, "if (o.ordersChecked() !== true ||", "if (o.ordersChecked() === false ||"), [T]),
 # ---- the order's cost against the daily cap
 ('cost: the cost is of a bid whatever the side', R, "maxCost = maxOrderCost(bookSide, yesPrice, count);", "maxCost = maxOrderCost('bid', yesPrice, count);", [T]),
 ('cost: the cost is of the typed price', R, None, sub((CALL, CALL_TYPED), ("maxCost = maxOrderCost(bookSide, yesPrice, count);", "maxCost = maxOrderCost(bookSide, " + TYPED + ", count);")), [T]),
 ('cost: the order at exactly the cap is refused', R, DAILY, DAY(cmp=">="), [T]),
 ('cost: the fee is not counted against the cap', R, DAILY, DAY(total="maxCost"), [T]),
 ('cost: the cost is not counted against the cap', R, DAILY, DAY(total="maxFee"), [T]),
 # ---- the commit before the send
 ('commit: any answer is taken', R, COMMIT_REFUSAL, "", [T]),
 ('commit: the maximum cost and the maximum fee are nothing', R, None, sub(("        immediateClose: close,\n        maxCost,\n        maxFee,\n", "        immediateClose: close,\n        maxCost: 0,\n        maxFee: 0,\n")), [T]),
 # ---- the day
 ('day: the order\'s date is taken from another moment', R, "const today = localDate(atMs);", "const today = localDate(0);", [T]),
 ('day: the day\'s cost is not checked', R, I3 + "if (!Number.isSafeInteger(spent) || spent < 0) return { refused: 'store-failed' };\n", "", [T]),
 # ---- the identical rule
 ('identical: nothing is identical', R, "if (recent.some(", "if (false && recent.some(", [T, TT]),

 # ---- the second look, right before the commit
 ('recheck: the latch is not looked at again', R, None, sub((C_SECOND + I + LATCH + "\n", C_SECOND)), [T]),
 # step 11b: the owner's setting looked at again, after the lock and before the caps' lift's look (a setting turned off during the reads; test: gateway-production-setting.test.ts)
 ('recheck: the owner\'s setting is not looked at again before the commit', R, I + PROD_AGAIN + NL, "", [TS]),
 ('recheck: the group is not looked at again', R, None, sub((G2L, I + "}")), [T]),
 ('recheck: the private feed is not looked at again', R, None, sub((L(G2L, I + FEED2, ""), L(G2L, ""))), [T]),
 # the second look's own change: its call of the guard becomes a bare test of the feed (the guard itself is the two `feed:` entries' and mutate-gateway-book.py's)
 ('recheck: the day\'s orders are not looked at again', R, None, sub((L(I + FEED2, I + ORD, I + PORT), L(I + FEED2, I + PORT))), [T]),
 # the error alarm stays after the latch; only the group moves

 # ======== step 9e-i: the immediate close (KaDesk's decision 46; test: gateway-close.test.ts) ========
 # ---- check 4 for a close: no group needed, a tripped group refuses it (`groupTripped`, fail closed); a resting order's branch is as it was
 # ---- the second look right before the commit: a close's trip is looked at again, a resting order's group as before
 ('recheck: a close is not looked at again for a trip', R, GRP2, L(I + "if (close) {", G2L), [TC]),

 # ======== Kenning's decision 39: one order group per exchange index (test: gateway-exchange-index.test.ts) ========
 ('exindex: the order carries the group of index 0, not its market\'s', R, "groupId = groupOf(exchangeIndex);", "groupId = groupOf(0);", [TX, TT]),
 ('exindex: a market that does not say its index is taken', R, "if (market.exchangeIndexGiven !== true || !validExchangeIndex(", "if (!validExchangeIndex(", [TX]),

 # ======== fluffyfiesta's decision 29 point 1: a move by Kalshi's amend (tests: gateway-amend-money.test.ts, gateway-amend-outcomes.test.ts) ========
 # the amended row is the move's commit: not awaited, the amend can land before the next order's day's cost counts the raise
 ('move: the amended row is not awaited before the amend is sent', R, "        wrote = await o.ledger.addOrderStep?.({", "        wrote = 'added';\n        void o.ledger.addOrderStep?.({", [TMM]),
 ('move: the daily cap does not count a move\'s raise', R, "amendOf !== undefined ? maxCost - amendOf.held.countedCost + (maxFee - amendOf.held.countedFee) :", "amendOf !== undefined ? 0 :", [TMM]),
 # fluffyfiesta's decision 30: a move's price is the YES price, and one written the old way (with a side) is refused, never read as YES
 ('move: a move that carries a side is read as a YES price', R, "  if (Object.hasOwn(v, 'side')) return undefined;\n", "", [TMO]),
 # an unknown outcome must hold the order: freed, a second move could go blind on an order whose price Kalshi may already have changed
 ('move: an unknown move frees the order for another move', R, "    log('gateway: a move was sent and its outcome is unknown; the order is not moved again this run');", "    amendPending.delete(key);\n    log('gateway: a move was sent and its outcome is unknown; the order is not moved again this run');", [TMO]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
