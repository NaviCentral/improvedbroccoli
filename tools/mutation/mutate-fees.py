"""Mutation checks for the fee formula and which fee applies, a guarded path (the fee bound feeds the order caps): each entry changes one thing in
packages/core/src/pricing/fees.ts, and the named tests (pricing/fees.test.ts) must then fail.

What matters most, and what the entries aim at:
- the formula: the exact fee m x 7 x c x p x (10000 - p) over 10^(s + 6), its factors (7, the multiplier, the count, p and 10000 - p), the scale of the exact fee, and the
  bound: the sum of the levels rounded up once (never each level, never down, never an exact total pushed up a unit), one money unit for each fill (the count, not the levels),
  and one grid step, the cent in use (CENT_GRID) or the grid the caller passes; a multiplier of 0 is a bound of 0;
- what is refused: no levels, a count that isn't a positive whole number, a price not strictly between $0 and $1, a negative multiplier, in both the exact fee and the bound;
- the book walk: best price first, one fee bound for the whole order, a level the purchase doesn't reach never looked at, a level it reaches checked, a quantity that isn't a
  positive whole number refused, a book too thin has no cost, and the cost is the price plus the bound;
- the fee types: only the taker formula's three words are accepted (a flat fee and an unknown type, the margin maker program's included, are withheld with their own reasons);
- which fee applies: the event's override pair when both halves are set, one half is unknown, otherwise the series' fee; a refused multiplier (negative, unreadable) but not
  a multiplier of 0;
- the overrides and their expiry: a change applies when readAt - 60 < its time <= now (each row's own read time, never the list's), the live updates after readAt - 60, one
  sequence by the time each takes effect (a change before an update at the same second, changes by time then id as text), an update deferred to the first change the re-read
  lists after it, an update clearing the override, and the changes after now listed as scheduled, both levels, sorted;
- the refusals of unreadable inputs: a row of another series, an unread fee-change list, one that skipped an entry (a count of NaN or below 0 too), one read before its row;
- the waiver: shown while it is in the future, never at or after its time.
Not covered here: the rows' age by `isOld` (types.ts; pricing/types.test.ts has it), the use of the fee in the value numbers and the legs (value.test.ts and legs.test.ts).

Ported from the older project's mutate-m3c2.py (its `unk:` and `fee:` entries aimed at fees.ts): 29 `unk:`, 16 `fee:`, 3 `walk:` and 1 `cost:` (the book walk's and the
cost's were `fee:` there), 49 in all; the comments the entries' passages sat in were not changed in improvedbroccoli's copy, so none had to be re-aimed. 89 more are new (138 entries in all). Not ported: its 3 entries
on the shared `isOld` and the freshness limit (they aim at types.ts, which has its own tests), and none were dropped for want of a test.
The entries marked "new" in a comment are written for improvedbroccoli.

Not entries, on purpose (a change here makes no difference anyone could see, so no test could catch it):
- `activeWaiverEnd` without its `feeWaiverExpirationTs !== null &&` check: `null > now` is false in JavaScript, so a null still gives null.
- `feeBound` without `!Number.isSafeInteger(grid)`: a grid that isn't a whole number makes `BigInt(grid)` throw a RangeError all the same.
- `byTimeThenRank` and `byScheduleThenId` returning 0 for equal ids: equal ids at the same time are the same change, and the sort is stable.

Cut to the money path by Kenning's decision 22: 4 entries, one per rule that guards money.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
P = 'packages/core/src/pricing/'
# source
FE = P + 'fees.ts'
# tests
FET = P + 'fees.test.ts'

GROUPS = {
    'unk': 'the refusals of unknown fields: which fee applies, in what order, and what keeps it from being known',
    'fee': "the fee formula and its bound: the exact fee's factors and scale, the rounding, the fills, the grid and what is refused",
}

# `eventChanges` and `seriesChanges` in the scheduled list
BY_ID = "  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;"

M = [
 ('unk: an unread event fee-change list is ignored', FE, "if (eventFeeChanges === null || seriesFeeChanges === null) return", "if (seriesFeeChanges === null) return", [FET]),
 ('fee: the exact total is rounded down, not up', FE, "const rounded = (numerator + denominator - 1n) / denominator;", "const rounded = numerator / denominator;", [FET]),
 ('fee: the factor 7 is 6', FE, "return m.units * 7n * sum;", "return m.units * 6n * sum;", [FET]),
 ('fee: each level adds one fill, not its count', FE, "(sum, l) => sum + BigInt(l.qty), 0n)", "(sum, l) => sum + 1n, 0n)", [FET]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
