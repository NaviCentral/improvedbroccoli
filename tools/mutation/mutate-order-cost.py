"""Mutation checks for an order's maximum cost and fee (the ledger is a guarded path, and the day's cost feeds the caps): each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/ledger/order-cost.ts (test: order-cost.test.ts) and packages/core/src/ledger/order-fee.ts (test: order-fee.test.ts). The rules are in the two modules' headers,
KaDesk's decision 26 point 2 and docs/market-data.md ("Fees", "For the order caps"). What the entries aim at:
- cost: `paidLimit` (the yes price for a bid, $1 less it for an ask; not always one of them, not inverted, the dollar exactly 10 000), `maxOrderCost` (the paid limit times the count: not the
  yes price, not another side, not another operator; the range check called; the safe-integer check, its bound exactly `Number.MAX_SAFE_INTEGER`, throwing a RangeError), and `check`
  (a price a safe integer strictly between 0 and 10 000, a count a safe integer above 0: each part dropped, each bound off by one in both directions, each message a RangeError);
- worst: `worstFeePrice` (the paid limit, or 50 cents above it: min not max, the cap dropped or at another value, the side ignored or flipped, the ask's $1-less price used);
- priced: `priced` (a fee pair is priced only with a type improvedbroccoli prices and a readable, non-negative multiplier: the type test dropped or inverted, the multiplier's null or negative
  check dropped, inverted or off by one, a zero taken or refused, the scale kept);
- since: `valuesSince` (the latest time at or before the start, ties at that time all counted, an earlier time not counted, a change at the start counted as at or before it and one a
  second after it as after, the row always counted, every change after the start counted, the `readAt` rule: with no change at or before the start the answer is undefined only when a
  change after it was listed at or before the row's read) and `largestMultiplierSince` (the four inputs each required, the 60 s margin taken from the time given and passed to both
  levels, the event's and the series' changes filtered by their own ticker, the fee in force the first largest, `compareExact`'s direction and ties in both loops, an unpriced value
  undefined at both levels, a half pair neither absent nor priced, the series counted only when the event's override may be absent, each `return undefined`);
- fee: `maxOrderFee` (feeBound at the worst price, with the count and `CENT_GRID`, the multiplier as given; the range check called and outside the try, so it throws; undefined, not
  a throw or a number, when feeBound throws);
- market: `feeOfMarket` (the market's `event_ticker` taken only as a non-empty text, read from that key; the priority given (step 9a), Background by default, for both reads; the core's clock in whole seconds, rounded
  down, the default Date.now; no live updates; the third argument the clock in seconds; only a fee of kind `value`; `largestSince` undefined for a time that is not finite and given in
  whole seconds, rounded down; the event ticker answered; a read that throws answers undefined).

Not entries, on purpose (the change is equivalent, or no test can tell):
- `Number.isSafeInteger(cost)` as `cost <= Number.MAX_SAFE_INTEGER` in `maxOrderCost`: the price and the count are safe integers above 0 (`check`), so the product is a positive integer or
  a float beyond 2^53, which is above the bound too (the entry with `<` instead is made);
- the row listed twice in `valuesSince` (`[row, row]`): the values are only compared for the largest and looked at for an override that may be absent, so a repeat changes nothing;
- `c.at > lastBefore` as `>=` in `valuesSince`: it assigns the same value again;
- `c.at > start` as `>=` in `valuesSince`: a change exactly at the start goes into the values either way (as the one at the start, or as one after it), and `pastAfter` can matter only when
  no change is at or before the start, which this change itself would be;
- `c.at === lastBefore` as `>=` or `<=` in `valuesSince`: the branch is reached only for a change at or before the start, so no change is later than `lastBefore`, and with none
  at or before the start the branch is not reached;
- the `pair.feeType === null ||` and `|| pair.multiplier === null` tests in `priced`: `includes(null)` is false, which the type test refuses anyway, and `parseExactDecimal(null)` is null,
  which the next line refuses; each half pair is undefined either way;
- `Math.floor` dropped from `largestSince`'s seconds: every change's time is a whole number of seconds, so `c.at <= start` and `c.at > start` agree for the fraction too;
- `Number.isFinite(fromMs)` as the global `isFinite`: `fromMs` is a number, and the two agree on numbers;
- `result.kind !== 'value'` as `result.kind === 'withheld'` in `feeOfMarket`: the fee result has only those two kinds;
- `nowMs` left out of `readEventView`'s dependencies: it stamps only `requestedAtMs`, which the fee does not read (`now` stamps the rows' `readAt`; the entry that passes the wrong clock as `now` is made);
- `DOLLAR` as the grid in `maxOrderFee`: `CENT_GRID` and `DOLLAR` are both 10 000, and `CENT_GRID` doubled, halved or zero is made;
- the comment texts, the types and the doc comments.

Cut to the money path by Kenning's decision 22: 6 entries, one per rule that guards money.
An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
S1 = 'packages/core/src/ledger/order-cost.ts'
T1 = 'packages/core/src/ledger/order-cost.test.ts'

GROUPS = {
    'cost': 'an order\'s most cost is its paid limit (the yes price for a bid, $1 less it for an ask) times its count, in a price strictly between $0 and $1 and a positive count, a RangeError for any other and beyond a safe integer',
    'worst': 'the paid price its fee per contract is largest at: its paid limit, or 50 cents when the limit is above it',
    'fee': 'an order\'s most fee: feeBound at the worst price, its count and the cent grid; a RangeError for bad input, undefined when feeBound can\'t answer',
}

M = []


def a1(name, old, new):
    M.append((name, S1, old, new, [T1]))


# ======================================================== order-cost.ts

# ---- cost
a1('cost: the paid limit is inverted (a bid pays $1 less)', "bookSide === 'bid' ? yesPrice", "bookSide !== 'bid' ? yesPrice")
a1('cost: the cost is the paid limit times one less than the count', "const cost = paidLimit(bookSide, yesPrice) * count;", "const cost = paidLimit(bookSide, yesPrice) * (count - 1);")
a1('cost: a cost beyond a safe integer is taken', "if (!Number.isSafeInteger(cost)) throw new RangeError('order cost: beyond a safe integer');", "")
a1('cost: a negative or zero count is taken', "!Number.isSafeInteger(count) || count <= 0", "!Number.isSafeInteger(count)")

# ---- worst
a1('worst: the larger of the paid limit and 50 cents', "return Math.min(paidLimit(bookSide, yesPrice), HALF);", "return Math.max(paidLimit(bookSide, yesPrice), HALF);")

# ---- fee
a1('fee: a bound beyond a safe integer answers 0', "  } catch {\n    return undefined;", "  } catch {\n    return 0;")

if __name__ == '__main__':
    main(M, groups=GROUPS)
