"""Mutation checks for never-flip and the exposure caps, a guarded path (the caps): each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/gateway/exposure.ts (the rules, pure; test: exposure.test.ts) and the gateway's exposure reads in
packages/core/src/gateway/gateway.ts: `FILL_MARGIN_MS`, `ORDER_PAGE_LIMIT`, `MAX_ORDER_PAGES`, `portfolioBehind`, `restingOrders`, `positionsOf`,
`exposureCheck`, and their calls in `checkAndCommit` (tests: gateway-exposure-reads.test.ts and gateway-exposure-count.test.ts). The rest of
`checkAndCommit` is mutate-gateway-checks.py's. The rules are exposure.ts's header, docs/order-entry.md "As built (step 9b-ii)" and docs/positions.md
"Never flip a position". What the entries aim at:
- the caps' values, and each rule's edge (`>` against `>=`);
- a market's exposure for a YES, a NO and a flat position, and the far side;
- never-flip: only on the far side, the far side's orders with the new one, against the position's size;
- the position caps refusing only an order that adds exposure; the event's markets (positions and orders) and its sum;
- the open-orders cap counting the new order;
- the order of the verdicts;
- the reads: the timestamp first, each read's arguments (resting, the order's account, the event or not, the page size, the cursor), each refusal's
  reason, the paging's ends, a list with an order that didn't parse, a market listed twice, a position that isn't a count;
- the lag check: the margin, no fill yet, a throw or a value that isn't a time, looked at after the reads and again before the commit;
- the orders in flight: improvedbroccoli's, the order's account's, matched by order ID or by client order ID, at their largest size, by event; the open orders
  counted once each, an immediate close left out;
- the account (step 12b, KaDesk's decisions 54 point 2, 56 point 2 and 57; tests: gateway-account.test.ts, with the reads and count tests): the order's account
  (read once, as `account`) is named by the positions read, the netting read, both resting-orders reads (the function's own line and each call), and the
  in-flight filter `c.subaccount === account`: each not named, the primary account (0) or another number, the filter dropped or fixed at 0. The account's
  own validity, its commit and its request are mutate-gateway-checks.py's.

Step 9e-i (KaDesk's decision 46 point 2 with the review amendments, docs/order-entry.md "As built (step 9e-i)"), guarded: `judgeClose` and the immediate-close mark
(group 'close' for `judgeClose` and the gateway's choice of it; the marks are in group 'flight'; tests: exposure.test.ts for the rules, gateway-close.test.ts for the gateway):
- `judgeClose`: the market's own position, the far side only (the near side and a flat market are `not-a-close`), the count (a whole number, above 0, within
  the position's size, `>` against `>=`, the size unsigned), the far-side orders of this market only (not the near side's, not other markets'), each far-side
  count checked (not a whole number, or negative: `never-flip`, fail closed, immediate closes included), what is added up (every far-side order, the close
  itself, immediate closes as well), the immediate close shortcut (`ok` only when no other far-side order counts, by `immediateClose !== true`, not by
  truthiness), the sum against the position (`<=`), and each verdict;
- `CountedOrder.immediateClose`: `judgeExposure` ignores the flag and counts such an order at its count;
- `exposureCheck`: `close` choosing `judgeClose` over `judgeExposure` (and not the other way), the arguments handed to `judgeClose`; improvedbroccoli's in-flight orders marked
  `immediateClose: c.immediateClose === true`, Kalshi's listed orders never marked.

Not entries, on purpose (no test could see a difference, or each of two guards covers the other):
- `far !== undefined &&` in never-flip: a book side is never undefined, so the next test is false for a flat market anyway;
- `if (out.has(p.ticker)) return undefined;` against `positionsOf`'s `p === null` test alone: a null entry has no ticker, so `typeof p.ticker` throws into
  the read's catch... (the null test itself is an entry);
- `typeof read !== 'object' || read === null ||` in `positionsOf`: `Array.isArray(read.markets)` of null throws, but the call sits outside a catch only
  for a resolved value, which the client never gives as null (the `Array.isArray` test is an entry);
- `Math.max(c.count, c.largestCount)` as `c.largestCount`: the store keeps `largestCount` at least `count`.
- `far === undefined ||` in `judgeClose`: a flat market's far side is undefined, and `i.bookSide !== undefined` is true for every side, so the next test refuses it
  anyway (the same as `far !== undefined &&` in never-flip);
- `resting === 0` as `resting <= 0`: `resting` only ever adds counts that passed the non-negative test above it.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
Cut to the money path by Kenning's decision 22: 25 entries, one per rule that guards money; two more went for the 300-entry cap: the market cap and the event cap removed outright (a test that catches the cap's value entry,
`MARKET_CAP` or `EVENT_CAP` raised by 100, is an order refused above the cap, and fails on the removal too): 23 entries; two more went for the same cap (2026-11-23), each subsumed by a sibling that stays: 'behind: never behind' (by 'behind: a throw counts as caught up' and 'behind: a time that is not a number counts as caught up') and 'flip: never-flip is not checked' (by 'flip: the closing orders leave out the new one'): 21 entries. Kenning's decision 55 cut one more (to hold the cap): 'check: the verdict is not used', a special case of 'check: the exposure check is not made' (the same refusal ignored; the test that catches it, gateway-exposure-count.test.ts, fails on the removal of the whole call too).
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
E = 'packages/core/src/gateway/exposure.ts'
G = 'packages/core/src/gateway/gateway.ts'
TE = 'packages/core/src/gateway/exposure.test.ts'
TR = 'packages/core/src/gateway/gateway-exposure-reads.test.ts'
TC = 'packages/core/src/gateway/gateway-exposure-count.test.ts'
TLIFT = 'packages/core/src/gateway/gateway-caps-lift.test.ts'


def L(*lines):
    """The lines joined with a line break."""
    return NL.join(lines)


NEVER_FLIP = L(
    "  const far = farSide(position);",
    "  if (far !== undefined && i.bookSide === far) {",
    "    const closing = far === 'ask' ? after.asks : after.bids;",
    "    if (closing > Math.abs(position)) return 'never-flip';",
    "  }",
)
OPEN = "  if (i.openOrders + 1 > OPEN_ORDERS_CAP) return 'open-orders-cap';"
# step 13b: the caps' lift, right after never-flip and before the market cap
LIFT_IF = "  if (i.capsLifted === true) return 'ok';"
LIFT = "  // The caps' lift (KaDesk's decision 59): the market, event and open-orders caps are skipped; never-flip above always applies." + NL + LIFT_IF

# the call, over several lines since a move (fluffyfiesta's decision 29 point 1) hands it its own count, key and order ID
CALL = L(
    "    const exposure = await exposureCheck(",
    "      account,",
    "      eventTicker,",
    "      ticker,",
    "      bookSide,",
    "      amendNow !== undefined ? amendNow.remainingCount : count,",
    "      nettingRead,",
    "      market.exchangeIndex,",
    "      resendOf?.orderKey ?? amendOf?.held.orderKey,",
    "      close,",
    "      subject.closingOnly === true,",
    "      lifted,",
    "      amendOf?.orderId,",
    "    );",
    "    if ('refused' in exposure) return exposure;",
)

# judgeClose (step 9e-i): lines shared with judgeExposure are anchored by their neighbours
JC_SHORT = "  if (resting === 0) return 'ok';"
JC_END = "  return all + i.count <= size ? 'ok' : 'never-flip';"

M = [
 # ---- exposure.ts: the caps
 ('cap: the market cap is 4 contracts', E, "export const MARKET_CAP = 300;", "export const MARKET_CAP = 400;", [TE]),
 ('cap: the event cap is 4 contracts', E, "export const EVENT_CAP = 300;", "export const EVENT_CAP = 400;", [TE]),
 ('cap: the open-orders cap is 4', E, "export const OPEN_ORDERS_CAP = 3;", "export const OPEN_ORDERS_CAP = 4;", [TE]),

 # ---- exposure.ts: a market's exposure and the far side
 ('exposure: a YES position leaves out its bids', E, "if (position > 0) return position + bids + Math.max(0, asks - position);", "if (position > 0) return position + Math.max(0, asks - position);", [TE]),
 ('exposure: a NO position leaves out its asks', E, "if (position < 0) return -position + asks + Math.max(0, bids + position);", "if (position < 0) return -position + Math.max(0, bids + position);", [TE]),

 # ---- exposure.ts: the orders by side, and the new order
 # judgeClose reads the position the same way, so the line is anchored by the `sidesOf` line above it, which is judgeExposure's alone

 # ---- exposure.ts: never-flip
 ('flip: the closing orders leave out the new one', E, "    const closing = far === 'ask' ? after.asks : after.bids;", "    const closing = far === 'ask' ? mine.asks : mine.bids;", [TE]),

 # ---- exposure.ts: the market and the event
 ('market: before counts the new order', E, "  const marketBefore = marketExposure(position, mine.bids, mine.asks);", "  const marketBefore = marketExposure(position, after.bids, after.asks);", [TE]),
 ('event: markets with a position only are left out', E, "  const tickers = new Set<string>([...i.positions.keys(), ...sides.keys(), i.ticker]);", "  const tickers = new Set<string>([...sides.keys(), i.ticker]);", [TE]),

 # ---- exposure.ts: the open orders
 ('open: the new order is not counted', E, OPEN, "  if (i.openOrders > OPEN_ORDERS_CAP) return 'open-orders-cap';", [TE]),

 # ---- gateway.ts: the lag check
 ('behind: a throw counts as caught up', G, "      last = o.lastFillMs();\n    } catch {\n      return true;", "      last = o.lastFillMs();\n    } catch {\n      return false;", [TC]),
 ('behind: a time that is not a number counts as caught up', G, "    if (typeof last !== 'number' || !Number.isFinite(last)) return true;", "    if (typeof last !== 'number' || !Number.isFinite(last)) return false;", [TC]),

 ('behind: the check before the commit is dropped', G, "    if (portfolioBehind(exposure.asOfMs)) return { refused: 'positions-behind' };\n", "", [TC]),

 # ---- gateway.ts: the resting-orders reads

 # ---- gateway.ts: the positions read

 # ---- gateway.ts: the exposure check
 ('check: the exposure check is not made', G, CALL + NL, "", [TR, TC]),
 ('check: a read that times out is taken as empty', G, "        (v) => (v === TIMED_OUT ? undefined : v),", "        (v) => (v === TIMED_OUT ? ([] as never) : v),", [TR]),
 ('check: a store unread is taken as empty', G, "    if (!Array.isArray(open)) return { refused: 'store-failed' };", "    if (!Array.isArray(open)) return { asOfMs };", [TR]),
 ('check: positions that cannot be read are taken as none', G, "    if (positions === undefined || positionsRead === undefined) return { refused: 'positions-unreadable' };", "    if (positions === undefined || positionsRead === undefined) return { asOfMs };", [TR]),

 # ---- gateway.ts: the orders in flight, and the open orders
 ('open: the orders in flight are left out', G, "    const openOrders = listed.size + inFlight.filter((c) => !c.immediateClose).length;", "    const openOrders = listed.size;", [TC]),

 # ======== Step 9e-i: judgeClose, the immediate-close mark, and the gateway's choice of it ========

 # ---- exposure.ts: judgeClose, the market's position and the far side

 # ---- exposure.ts: judgeClose, the count

 # ---- exposure.ts: judgeClose, the far-side orders that count

 # ---- exposure.ts: judgeClose, the immediate close shortcut and the sum
 ('close: an immediate close in flight lets the close through beside a resting order', E, JC_SHORT, "  if (resting === 0 || all > resting) return 'ok';", [TE]),
 ('close: the close itself is not in the sum', E, JC_END, "  return all <= size ? 'ok' : 'never-flip';", [TE]),

 # ---- gateway.ts: exposureCheck's choice of judgeClose, and what it is given

 # ---- gateway.ts: the marks on the orders in flight

 # ---- the caps' lift in the rules (step 13b, KaDesk's decision 59): the market, event and open-orders caps skipped, never-flip not
 ('lift: the lift skips never-flip too (it comes before it)', E, None, sub((NEVER_FLIP + NL + NL + LIFT, LIFT + NL + NL + NEVER_FLIP)), [TE, TLIFT]),
]

GROUPS = {
    'lift': "the caps' lift (step 13b): exactly true skips the market, event and open-orders caps and not never-flip, and the gateway tells the rules",
    'cap': "the caps' values",
    'exposure': "a market's exposure for a YES, a NO and a flat position",
    'flip': 'never-flip: the far side, the new order, the position\'s size, its place first',
    'market': 'the per-market cap: an order that adds exposure, the edge',
    'event': "the per-event cap: the event's markets and its sum",
    'open': 'the open-orders cap: the new order, each order once, an immediate close left out',
    'behind': "the portfolio caught up with the latest fill: the margin, no fill, a throw, after the reads and before the commit",
    'check': "the exposure check: its place, the reads' order and deadlines, each refusal's reason",
    'close': "judgeClose (the far side, the count, the far-side orders that count, the immediate close shortcut, the sum, each verdict) and the gateway's choice of it",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
