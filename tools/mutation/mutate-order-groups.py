"""Mutation checks for Kalshi's order-group calls, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers the order-group code of packages/core/src/kalshi/orders.ts (test: orders.test.ts): `GROUP_ID`, `GROUP_COST` and `MAX_GROUP_LIMIT`, and the section from
"order groups (step 8a)" to the end of `createOrderClient` (`parseGroup`, `groupRoute`, `tradingAccount`, `groupReadQuery`, `groupEarly`, `createGroup`, `groupReadFailed`, `getGroup`,
`listGroups`, `groupChange`, the three admin calls and the returned object's group members), and `kalshiCode` and `shownCode`. The rules are the module header's "Order
groups" and "Logging" bullets. What the entries aim at:
- the routes and methods: a create is `POST /portfolio/order_groups/create`, a get `GET /portfolio/order_groups/{id}`, a list `GET /portfolio/order_groups`, a trigger
  `PUT .../{id}/trigger`, a reset `PUT .../{id}/reset` and a delete `DELETE .../{id}`; the two reads name `?subaccount=<the trading account>` (else `?subaccount=0`) and no other call names a subaccount in its path;
- the trading account (step 12b, KaDesk's decisions 56 and 57; `tradingAccount`, from `options.account`): a create refuses `no-subaccount`, with no request, when it is undefined, throws or
  isn't an integer 0 to 63 (after the key's refusals), before it is queued and again at send time, inside the writer's task (the account of the send, in the same tick as
  the key; one gone invalid in the queue sends nothing), and its body is `{contracts_limit, subaccount: <account>, exchange_index: <the index asked for>}`; the two reads fall back to `subaccount=0` in the
  same cases, and name the account of the send, read inside the writer's task as a create's is (a keys change in the queue can't give one false `not_found`); the writes (trigger, reset, delete) name no account;
- the exchange index (Kenning's decision 39): a create's body carries it, a trigger's, a reset's and a delete's query `?exchange_index=<n>` (never signed);
- the priorities (a trigger 'kill'; a get, a list and a delete 'cancel'; a create and a reset 'order') and the cost (GROUP_COST, 10, for every call and every attempt);
- the units: whole contracts only, from 100 to `MAX_GROUP_LIMIT`, a multiple of 100, sent divided by 100; a limit read back is in 0.01-contract units;
- the ID form (letters, digits, `_` and `-`, 1 to 200), for the input of a get, a trigger, a reset and a delete and for a created ID, with the key checked before the ID;
- a create's single try after a lost attempt (a 429 is still retried), and its outcome: 200 or 201 with an ID of the form is created, a 4xx is refused with its code (a
  404 too), and anything else is unknown;
- a trigger's, a reset's and a delete's outcome: 200 is done; after a lost attempt any 4xx is unknown; otherwise a 404 is not-found with its code and another 4xx is
  refused; a get's 404 is not-found even after a lost attempt;
- the empty list and the empty `orders` (a missing or null one is empty, any other non-list is unreadable);
- parsing that is strict where it decides (the ID, `is_auto_cancel_enabled`, the list's items, the order IDs) and lenient where it doesn't (an unreadable or missing
  `contracts_limit_fp` is left out, the group still reads);
- the local refusals: the key's refusals first, then the ID's form, with no request;
- the keys: a create, a trigger, a reset and a delete are checked (`groupEarly(writeKey, ...)`) and signed with the trading key; a get and a list with the read key,
  since the trade-only trading key can't read groups (so a read works with production orders off); `groupEarly` uses the key function it is given;
- Kalshi's own code in the log (`kalshiCode`, `shownCode`): shown after the mapped code, as `, Kalshi's code <own>`, only when it is a plain lowercase word
  (`/^[a-z][a-z0-9_]{1,40}$/`, taken from the error's `code`, never its message) and differs from the mapped code, on the seven lines that use `shownCode` (a
  create's refusal, a get's not-found and read-failed, a list's read-failed, a change's lost attempt, not-found and refusal);
- the log's fixed phrases, with no group ID, order ID, Kalshi's message or key ID;
- the limit's update (step 13b, `updateGroupLimit`, with `groupWrite`'s answers shared with the trigger): `PUT .../{id}/limit?subaccount=<account, the reads' rule>`, the body
  `{contracts_limit: <whole contracts>}`, the trading key, priority 'cancel', whole contracts from 100 to `MAX_GROUP_LIMIT` refused `bad-request` otherwise;
- the returned object's seven group members.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.

Not entries, on purpose (the change is equivalent, or no test can tell):
- `typeof contractsLimit !== 'number'` or `!Number.isSafeInteger(contractsLimit)` dropped alone: each is made redundant by the other and by the bounds (a non-number is
  not a safe integer; an unsafe integer is above `MAX_GROUP_LIMIT`; NaN, a fraction and a non-multiple fail `% 100`). Dropped together they are an entry.
- `updateGroupLimit`'s `typeof contractsLimit === 'number' &&` dropped alone (the former entry 'update: a limit that is not a number is taken'): `Number.isSafeInteger` is false for any non-number without coercing it (`'10000'`, `null`, `[200]`, `true`), so the same refusal.
- `contractsLimit < 100` as `< 1` or `<= 99`: a limit from 1 to 99 is not a multiple of 100, so `% 100 !== 0` refuses it either way.
- `answer.status < 500` as `<= 500` or `< 600` in `createGroup` and `groupChange`: an answer of 500 or more is a lost attempt, so `writeWithRetry` never hands it on as an answer.
- `endedWithoutAnswer('group-create', lost, local)` with `lost` as `false`: with `retryLost` false a lost attempt ends the call at once with no `local`, and a `local`
  comes only from an attempt that was not lost (a 429 before it), so `lost` is never true when `local` is set.
- `encodeURIComponent(orderGroupId)` in `groupRoute`, dropped: every ID that gets past `GROUP_ID` holds only characters the function leaves alone.
- the `v.contracts_limit_fp !== undefined && v.contracts_limit_fp !== null` guard in `parseGroup`, in whole or in part: `countUnits` gives null for undefined and null,
  so the guard only saves a call.
- `group.orderIds = [...(orders as string[])]` as `orders` (a copy of the list, not the list): no test holds on to both.
- the `OrderClient` and `OrderGroupAdmin` interfaces, `type`s and casts (types only: the tests run without a type check, which is the typecheck's job).
- `typeof v === 'number'` in `isAccount` (orders.ts, which has no entries since Kenning's decision 22) dropped: `Number.isInteger` is false for every non-number, text included.
- `groupEarly`'s `[] | [unknown]` rest parameter and its final `return undefined` (a type shape and the default the callers test with `!== undefined`).

The amend (fluffyfiesta's decision 26 point 2; `validAmend` and `amend` in orders.ts, test: orders-amend.test.ts) has its entries here too, as the one script over
orders.ts, for its two rules that guard money: Kalshi's `count` is the order's total, what has filled plus what should rest (sent as the rest alone,
an amend would leave less resting than asked, and a caller would count the wrong size); and an amend sent with no answer to read, or answered with a
408, a 5xx, any status outside create's refusal statuses or an unknown-outcome code, is `unknown`, never refused (a refused amend tells the caller
nothing moved, and it could send again blind), and so is a 200 that names another order (Kalshi's known defect: its figures are another order's,
and taken as amended they would be counted for this one), a refusal status whose body failed mid-read (its hidden code could be an unknown-outcome
one), and a 200 counting more than the amend asked (what it filled and what rests after it come out of the remainder asked, so a correct answer
can't hold more).

Cut to the money path by Kenning's decision 22: 13 entries, one per rule that guards money (Kenning's decision 39 added the two index entries and trimmed three that the same tests catch through another entry on the same
rule: the trigger's method as a GET (the tails' swap is caught by the same route test), the smallest limit (Kalshi refuses a limit of 0 itself) and a create's other answers (the unreadable ID's entry covers the create's unknown)). The amend's six entries (fluffyfiesta's decision 26 point 2) make 19.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
H = 'packages/core/src/kalshi/orders.ts'
T = 'packages/core/src/kalshi/orders.test.ts'
TA = 'packages/core/src/kalshi/orders-amend.test.ts'

GROUPS = {
    'route': 'each call\'s method and path, body and subaccount query (on the two reads only)',
    'index': 'a create names its exchange index in the body, a trigger, a reset and a delete in the query (Kenning\'s decision 39)',
    'key': 'the writes are checked and signed with the trading key, a get and a list with the read key',
    'priority': 'a trigger is kill; a get, a list and a delete are cancel; a create and a reset are order',
    'units': 'a create takes whole contracts from 100 to MAX_GROUP_LIMIT, a multiple of 100, and sends them divided by 100',
    'create': 'a create is checked early, tried once after a lost attempt, and is created, refused, or unknown as documented',
    'change': 'a trigger, a reset and a delete are done, unknown, not-found or refused as documented, with a lost attempt making any 4xx unknown',
    'update': "the limit's update (step 13b): PUT .../{id}/limit?subaccount=<account>, the body {contracts_limit: whole contracts}, the trading key, priority cancel, whole contracts from 100 to MAX_GROUP_LIMIT",
    'amend': "the amend (fluffyfiesta's decision 26 point 2): count is the total, filled plus what should rest; no answer, a 408, a 5xx, an unknown-outcome code or a refusal status whose body failed mid-read is unknown, never refused; so is a 200 naming another order or counting more than the amend asked",
}

# the longer passages some entries share
CHANGE_4XX = "    if (answer.status >= 400 && answer.status < 500) {" + NL + "      const code = codeOf(answer.status, answer.body);" + NL + "      if (lost) {"
CHANGE_FINAL = "    log(call, `answer ${answer.status}; outcome unknown`);" + NL + "    return { kind: 'unknown' };"
PRIORITY = "    const priority: WritePriority = call === 'group-trigger' ? 'kill' : call === 'group-delete' ? 'cancel' : 'order';"

M = [
 # ---- routes
 ('route: a trigger and a reset swap their tails', H, "call === 'group-trigger' ? '/trigger' : '/reset'", "call === 'group-trigger' ? '/reset' : '/trigger'", [T]),
 # ---- keys
 ('key: a trigger and a reset are signed with the read key', H,
  "'/trigger' : '/reset')}${query}`, writeKey, {});",
  "'/trigger' : '/reset')}${query}`, readKey, {});", [T]),
 # ---- the limit's update (step 13b): PUT .../{id}/limit?subaccount=<account>, the body {contracts_limit: whole contracts}, the trading key, priority cancel
 ('update: the body is in 0.01-contract units', H, "{ contracts_limit: contractsLimit / 100 }", "{ contracts_limit: contractsLimit }", [T]),
 # ---- the exchange index (Kenning's decision 39): in a create's body, and in the query of a trigger, a reset and a delete (the signature covers the path without it)
 ('index: a create names index 0 whatever it is asked', H, "subaccount: sendAccount, exchange_index: exchangeIndex }", "subaccount: sendAccount, exchange_index: 0 }", [T]),
 ('index: a trigger, a reset and a delete name no index', H, "const query = `?exchange_index=${exchangeIndex}`;", "const query = '';", [T]),
 # ---- priorities
 ('priority: a trigger goes as order', H, PRIORITY, "    const priority: WritePriority = call === 'group-trigger' ? 'order' : call === 'group-delete' ? 'cancel' : 'order';", [T]),
 # ---- units
 ('units: a create sends the limit in 0.01-contract units', H, "contracts_limit: contractsLimit / 100,", "contracts_limit: contractsLimit,", [T]),
 ('units: a limit above the largest is taken', H, "      contractsLimit > MAX_GROUP_LIMIT ||" + NL, "", [T]),
 ('units: a limit that is not a multiple of 100 is taken', H, "      contractsLimit > MAX_GROUP_LIMIT ||" + NL + "      contractsLimit % 100 !== 0", "      contractsLimit > MAX_GROUP_LIMIT", [T]),
 # ---- create
 ('create: a lost attempt is tried again', H, "      false," + NL + "    );", "    );", [T]),
 ('create: a created ID that cannot be read is created', H,
  "gave no group ID of the expected form; outcome unknown`);" + NL + "      return { kind: 'unknown' };",
  "gave no group ID of the expected form; outcome unknown`);" + NL + "      return { kind: 'created', orderGroupId: String(id) };", [T]),
 # ---- a trigger, a reset and a delete
 ('change: a 404 after a lost attempt is not-found', H, CHANGE_4XX, CHANGE_4XX.replace("if (lost) {", "if (lost && answer.status !== 404) {"), [T]),
 ('change: any other answer is done', H, CHANGE_FINAL, CHANGE_FINAL.replace("return { kind: 'unknown' };", "return { kind: 'done' };"), [T]),
 # ---- the amend (fluffyfiesta's decision 26 point 2)
 ('amend: count is what should rest, not the total', H, "const total = r.filledCount + r.remainingCount;", "const total = r.remainingCount;", [TA]),
 ('amend: no answer is not-sent', H,
  "      log('amend', `${wire.kind === 'redirect' ? 'a redirect was refused' : 'no answer'}; outcome unknown`);" + NL + "      return { kind: 'unknown' };",
  "      return refusedLocally('amend', 'not-sent');", [TA]),
 ('amend: a 408, a 5xx or an unknown-outcome code is refused', H,
  "    if (CREATE_REFUSAL_STATUSES.has(wire.status) && !outcomeUnknown(wire.status, wire.body)) {" + NL + "      const code = amendCodeOf(",
  "    if (wire.status >= 400) {" + NL + "      const code = amendCodeOf(", [TA]),
 ('amend: a 200 naming another order is amended', H, "  if (order_id !== orderId) return 'another-order';" + NL, "", [TA]),
 # caught by "a %s whose body fails mid-read is unknown, never refused" (400, 401, 403, 404, 409 and 429): each is refused instead
 ('amend: a refusal status whose body failed mid-read is refused', H,
  "    if (wire.body === undefined) {" + NL + "      log('amend', `the answer ${wire.status} could not be read; outcome unknown`);" + NL
  + "      return { kind: 'unknown' };" + NL + "    }" + NL, "", [TA]),
 # caught by the six "a 200 with ... is unknown, never amended" cases (a fill, a remainder or both above the remainder asked): each is amended instead
 ('amend: a 200 counting more than the amend asked is amended', H,
  "  if ((amended.filledByAmend ?? 0) + (amended.remainingCount ?? 0) > remainingAsked) return 'more-than-asked';" + NL, "", [TA]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
