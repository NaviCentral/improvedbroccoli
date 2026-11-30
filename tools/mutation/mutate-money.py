"""Mutation checks for the integer money code, a guarded path (it feeds the money caps): each entry changes one thing in packages/core/src/money.ts, and the named tests must then fail.

The tests are money.test.ts beside it, and (where the Kalshi parser reads prices, quantities, balances and positions through it) kalshi/parse.test.ts.
What matters most, and what the entries aim at:
- the scales: prices 4 decimals, quantities 2, money 6, and each parser using its own;
- no float ever stands in for a value, and a value with more decimals than its scale is refused, never rounded or cut;
- the sign survives, and `-0` never comes out;
- a value that is not a safe integer is refused, in both directions (parse and format);
- only a plain decimal is accepted (no exponent, no empty or bare-dot text, nothing after the digits);
- `formatDecimal` pads, places the point and signs correctly;
- `checkedAdd`, `checkedMultiply` and `checkedCost` (the gateway's cost sums, KaDesk\'s decision 21): a non-number, a non-finite or fractional or negative input, and an input or a result past the safe-integer limit are refused, never computed with, and `-0` never comes out; `checkedCost` is quantity times price, in $0.000001 units.

Not entries (equivalent mutations no test can tell apart): dropping the `typeof n === 'number'` test in `usable` (`Number.isSafeInteger` already refuses every non-number, so the result is the same), and dropping `Object.freeze` from `REFUSED` (the frozen shape is a defence against a caller changing the shared refusal, which no test exercises).

Cut to the money path by Kenning's decision 22: 3 entries, one per rule that guards money.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
MN = 'packages/core/src/money.ts'
MT = 'packages/core/src/money.test.ts'

GROUPS = {
    'checked': 'checkedAdd, checkedMultiply and checkedCost: bad input and overflow are refused, and the sum or product is right',
}

M = [
 ('checked: a negative value is usable', MN, "Number.isSafeInteger(n) && n >= 0;", "Number.isSafeInteger(n);", [MT]),
 ('checked: a result past the limit is accepted', MN, "return usable(n) ? { ok: true, value: n === 0 ? 0 : n } : REFUSED;", "return Number.isFinite(n) ? { ok: true, value: n === 0 ? 0 : n } : REFUSED;", [MT]),
 ('checked: checkedCost is in the wrong scale', MN, "return checkedMultiply(quantity, price);", "return checkedMultiply(quantity, typeof price === 'number' ? price * 10 : price);", [MT]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
