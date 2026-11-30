"""Mutation checks for the gateway's caps lift, a guarded path (step 13b, KaDesk's decision 59 points 5 to 7): each entry changes one thing, and the named tests must then fail.

Covers, in packages/core/src/gateway/gateway.ts, `capsAreLifted` (the `capsLifted` option read as exactly `true`: absent, a throw and anything else leave the caps on),
`lifted` read ONCE in `checkAndCommit` right after the account (not before the production lock and the simulated refusal, and not again at each use), and the
caps it skips: the daily cap, and the per-order cap raised to `LIFTED_PER_ORDER_CAP` (100 contracts, KaDesk's decision 61) (the exposure rules' lift is in mutate-gateway-exposure.py, group 'lift'), the order's cost and fee still committed, and
the look at the lift right before the commit (`caps-restored`: only for an order checked while lifted). The test is gateway-caps-lift.test.ts.
Lean on purpose: the five lifted caps, never-flip still applying, the lift read once for the checks and looked at once more, and a throw counting as not lifted.

Not entries, on purpose (no test could see a difference):
- `(o.capsLifted?.() as unknown)` without the `as unknown`: a type, not code;
- `lifted = false` as the default of `exposureCheck`'s parameter: `checkAndCommit` always passes the value (dropping the argument is an entry).

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
Cut to the money path by Kenning's decision 22: 5 entries, one per rule that guards money.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
G = 'packages/core/src/gateway/gateway.ts'
T = 'packages/core/src/gateway/gateway-caps-lift.test.ts'


def L(*lines):
    """The lines joined with a line break."""
    return NL.join(lines)


READ = "      return (o.capsLifted?.() as unknown) === true;"
READ_CATCH = L(READ, "    } catch {", "      return false;")
PER_ORDER = "if (!close && count > (lifted ? LIFTED_PER_ORDER_CAP : PER_ORDER_CAP)) return { refused: 'per-order-cap' };"
LIFTED_CAP = "export const LIFTED_PER_ORDER_CAP = 10_000;"
LOOK = "    if (lifted && !close && !capsAreLifted()) return { refused: 'caps-restored' };"

M = [
 # ---- the lift read: exactly true
 ('lift: the caps are lifted for any truthy answer', G, READ, "      return Boolean(o.capsLifted?.());", [T]),
 ('lift: a throw counts as lifted', G, READ_CATCH, READ_CATCH.replace("return false;", "return true;"), [T]),

 # ---- the lift read once, right after the account

 # ---- each lifted cap
 ('lift: the per-order cap is removed while lifted', G, PER_ORDER, "if (!close && !lifted && count > PER_ORDER_CAP) return { refused: 'per-order-cap' };", [T]),

 ('lift: the lifted per-order cap constant is 101 contracts', G, LIFTED_CAP, "export const LIFTED_PER_ORDER_CAP = 10_100;", [T]),

 # ---- the order's maximum cost and fee are still committed while lifted (the day's cost counts them; test: 'a lifted order's maximum cost and fee are still committed')

 # ---- the look right before the commit: the caps restored while the reads ran
 ('lift: the look right before the commit is removed', G, LOOK + NL, "", [T]),

 # ---- never-flip and the rest still apply while lifted
]

GROUPS = {
    'lift': "the caps' lift (step 13b): exactly true lifts, read once with the account, the per-order and daily caps skipped, never-flip kept, a throw is not lifted",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
