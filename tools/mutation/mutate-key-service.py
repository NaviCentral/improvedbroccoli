"""Mutation checks for main's signed trigger and reset of an order group, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers `orderGroupCall` of apps/desktop/src/key-service.ts (test: key-service.test.ts). The rules are docs/stopping.md, "The order group, Kalshi's backstop", and Kenning's decisions 6 and 39
(a group lives on one exchange index, and Kalshi's trigger and reset name it in the query). What the entry aims at:
- the trigger and the reset send the group's own `exchange_index` in the query, so a trigger reaches the shard the group lives on, never another.

Not entries, to stay within the budget of 300 (Kenning's decision 22): the invalid-index refusal of `runOrderGroupCall` (it is 'failed' with nothing sent, which the kill switch retries, so it
fails closed), and `signedCall`'s rules in packages/kalshi-keys/src/signed-request.ts (the query is never signed, so a signed query would make Kalshi refuse the call, which is 'failed' and
retried; a path holding `?` is refused): both fail closed, and small.test.ts holds their tests.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
K = 'apps/desktop/src/key-service.ts'
T = 'apps/desktop/src/key-service.test.ts'

GROUPS = {
    'margin': "the margin group's trigger and reset go to the margin route in the app's perps subaccount, none with no subaccount, and only its own 404 codes confirm (decision 52's 142a)",
    'index': "a trigger and a reset name the group's own exchange index in the query",
}

M = [
 ('index: the trigger names index 0, not the group\'s', K, "      { exchange_index: String(exchangeIndex) },", "      { exchange_index: '0' },", [T]),
 # ---- decision 52's 142a: the margin group's call, in the app's perps subaccount
 ('margin: the margin call names no subaccount', K, "        { subaccount: String(subaccount) },", "        {},", [T]),
 ('margin: the margin call goes to the event route', K, "        `/margin/order_groups/${encodeURIComponent(orderGroupId)}/${action}`,", "        `/portfolio/order_groups/${encodeURIComponent(orderGroupId)}/${action}`,", [T]),
 ('margin: with no subaccount recorded the call goes', K, "      if (subaccount === null || !Number.isInteger(subaccount) || subaccount < 1 || subaccount > 63) {", "      if (false) {", [T]),
 ("margin: the margin group's not_found fails", K, "new Set(['order_group_not_found', 'not_found']);", "new Set(['order_group_not_found']);", [T]),
 ("margin: an event group's not_found confirms", K, "const EVENT_GROUP_NOT_FOUND: ReadonlySet<string> = new Set(['order_group_not_found']);", "const EVENT_GROUP_NOT_FOUND: ReadonlySet<string> = new Set(['order_group_not_found', 'not_found']);", [T]),
 ('margin: any 404 confirms', K, "err.status === 404 && typeof err.code === 'string' && notFound.has(err.code)", "err.status === 404", [T]),
 ('margin: a failed re-read drops the run\'s number', K, "    return this.perpsSubaccount ?? this.lastPerpsNumber;", "    return this.perpsSubaccount;", [T]),
 ('margin: the run\'s last number is never kept', K, "    if (perpsNumber !== null) this.lastPerpsNumber = perpsNumber;", "", [T]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
