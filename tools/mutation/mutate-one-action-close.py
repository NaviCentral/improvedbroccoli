"""Mutation checks for the one-action Close, a guarded path (it cancels improvedbroccoli's orders, sends an order that fills at once and puts orders back, all through the
gateway): each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/gateway/one-action-close.ts (the whole module; tests: one-action-close.test.ts and one-action-close-edges.test.ts) and the Close's wiring in
packages/core/src/core-control.ts (test: core-control.test.ts). The rules are the module's header, docs/order-entry.md ("As built (step 9e-iii)"), docs/positions.md
("The immediate close") and KaDesk's D46 point 6. Lean entries (KaDesk\'s D44 point 2): decisions, limits and fail-closed branches, and the rules that keep data
out of the logs.
What the entries aim at:
- the trading account (step 12b, KaDesk's decision 57): `account()` read once per Close and once per put-back and refused `no-subaccount` before anything is read, cancelled or
  sent (the refusal dropped, a throw taken as the primary account, a value that is not an integer 0 to 63 taken), every read naming it (the positions, Kalshi's list, the
  read-backs), and the filters of improvedbroccoli's own orders, the lagging row and the rows in flight comparing with it, not with 0;
- the busy flag the Close shares with the put-back (checked, set, cleared), the book watched and released (no press since fluffyfiesta's decision 15, cut 1: its entry went with it), a
  stop (at the catch-up, between the cancels, after them, in the read-back of the close);
- the reads, in order (the catch-up, the market after it, Kalshi's list, the store, the position last, the fill floor checked again): the catch-up's tries and
  margin, a market that is not the one asked for, a position that names the market twice or is not whole, an order that is not usable, any read that fails;
- flat (the offers dropped, the fraction left to Kalshi's site, the whole contracts sized), the pre-checks before any cancel (the market active, the book
  usable: live, reliable, heard from lately, each side a price or empty, not crossed or locked, the opposite side present, a price worked out on the grid)
  and the same two checks after the wait, on the market read again;
- the price (`closePrice`, fluffyfiesta's decision 26 point 3, fluffyfiesta's decision 28): `slippageLimit` of the far side's best opposite price, 3 steps of the market's grid through it,
  never the best price itself; nothing to price against (a crossed or locked book, an empty opposite side) refuses `no-price` before any cancel. No
  centre, no last trade, no band and no confirmation (fluffyfiesta's decision 15, cuts 2 and 3);
- the far side: an order improvedbroccoli didn't place blocks, improvedbroccoli's own told by source, account, client order ID in either case or order ID, a lagging canceled row
  (source, account, market, state and order each checked) taken as improvedbroccoli's, one in flight refusing (the near side, another market, an immediate close and a
  listed order excluded);
- the cancels (stop at the first that is not answered `canceled`), the 10 s wait for Kalshi's list, the read-back of what was cancelled (only an ended
  order counts, the remaining count offered, an executed one not offered, an unreadable one not offered), not confirmed refusing with the offers kept;
- the re-read sizing (the position again, flat, a side change refused, the fraction, the basis the answer compares with) and the answer (not placed keeps the
  offers, a fill drops them, nothing filled keeps them only if the signed position is unchanged);
- the put-back: the far side only, the total with listed, in-flight and placed orders (each fits exactly), whole contracts, the position re-read before each
  order, `closingOnly` on each (no close, no press, no confirmation), what each answer does to its offer, the offers' 10-minute life, the lagging list;
- the deadlines (20 s for a read, 60 s for a place);
- core-control.ts: the Close built after the guard in a real run only, from the right pieces (the gateway, the store, the account's reads, the fill floor,
  the account (the account keys', asked at each use), the book and its watch), `readMarketOrders` (the account it is given, the filters, the page limits, whole or undefined, the read-back's scan), the Close's failure saying one fixed
  line, and the Close stopped ahead of the guard and the gateway at shutdown.

Not entries, on purpose (no test could see a difference, or each of two guards covers the other):
- `&& !notAsked` in `confirmed` and the patience of the wait: an order that was not asked is still listed, so the wait fails on its own; the wait's own clock
  bound and its count of reads cover each other under a scripted clock;
- `if (stopped) return undefined;` at the top of `caughtUp`'s loop and the `stopped` check inside the cancels' read-back loop: the result is `stopped` through
  `readWorld` and the check after the loop;
- the top-of-`close` and top-of-`putBack` `if (stopped)` lines: `readWorld`'s catch-up refuses `stopped` the same way (the stop of the put-back loop is an entry);
- `covers`' own look at a floor that throws or is not finite: `caughtUp` has refused such a floor already, so only a floor that changes in between reaches it;
- the second `skipped` check of `readMarketOrders` (before the page's orders are read): the one after the loop covers it for the resting list;
- `listResting`'s and `readOpen`'s `Array.isArray` lines, and the `typeof order !== 'object'` line of `readMarketOrders`: what follows throws, and the outer
  `catch` gives the same unreadable;
- `lateStale`'s second look at the offers' age in the put-back: the age checked right before each order covers it (that one is an entry);
- `within`'s timer and `sleep`'s `unref`: a process detail;
- `closePrice`'s `if (opposite === null) return undefined;` removed alone: `slippageLimit` gives no limit for a best price that is not a price, so `closePrice`
  is undefined either way (the entry on an empty opposite side prices it from the owner's own side instead);
- `closePrice`'s `isPrice(limit) ?` test: `slippageLimit` gives a price on the grid or undefined;
- `startGateway`'s `runSynthetic` guard in core-control.ts: `startGateway` is called only from `startReconciler`, which already returns in a simulated run, so the guard
  is redundant and "builds none in a simulated run" covers the behaviour;
- the `oneCloseStopped` guard in `stopOneClose` and the failed-init call of `stopOneClose` (core-control.ts): it has two callers, the failed-init backstop and the
  shutdown; the shutdown runs once, and a failed init can't come after the Close is built (`startOrdersSide` is init's last step), so no Close exists when init fails.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.

Cut to the money path by Kenning's decision 22: 6 entries, one per rule that guards money. fluffyfiesta's decision 15's cut 1 took the press's entry; cuts 3 and 2 (fluffyfiesta's decision 28)
re-pointed the close's intent (it carries no `noConfirmation`) and added three on the Close's price, which had none: the slippage limit, and a crossed or locked
book and an empty opposite side each refused before the cancels: 8 entries.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
P = 'packages/core/src/gateway/one-action-close.ts'
T = 'packages/core/src/gateway/one-action-close.test.ts'


def L(*lines):
    """The lines joined with a line break."""
    return NL.join(lines)




# ---- one-action-close.ts
BUSY_CLOSE = L("      try {", "        if (running) return { kind: 'refused', reason: 'busy' };")
BUSY_PUT = L("        if (running) return { kind: 'refused', reason: 'busy' };", "        if (typeof ticker !== 'string' || ticker === '') return { kind: 'none' };")
BUSY_ALONE = "    if (running) return busy;" + NL
CLOSE_INTENT = "placeSafely(intentFor(ticker, far, price, count, true))"
# `closePrice` (fluffyfiesta's decision 28 points 1 and 2): the crossed or locked book, which leaves nothing to price against, and the limit
CROSSED = "if (bid !== null && ask !== null && bid >= ask) return undefined;"  # its comment, "crossed or locked", stays
LIMIT = "      const limit = slippageLimit({ bookSide: far, best: opposite, priceRanges: market.priceRanges });"
PUT_FLIGHT = "        if (listedTotal + placedTotal + inFlightTotal + whole > Math.abs(again)) {"

M = [
 # ---- one at a time, the book watched
 ('busy: a Close or a put-back while another runs is not refused (the flag is not looked at)', P, None,
  sub((BUSY_CLOSE, "      try {"), (BUSY_PUT, "        if (typeof ticker !== 'string' || ticker === '') return { kind: 'none' };"), (BUSY_ALONE, "")), [T]),

 # ---- stopped

 # ---- the reads

 # ---- flat and the size

 # ---- before any cancel, and after the wait

 # ---- the price
 ('close: the close is sent on the near side', P, CLOSE_INTENT, "placeSafely(intentFor(ticker, far === 'ask' ? 'bid' : 'ask', price, count, true))", [T]),
 # the grid and the book are still checked; only the price sent changes
 ('price: the best opposite price itself is sent, not the slippage limit', P, LIMIT,
  "      const limit = slippageLimit({ bookSide: far, best: opposite, priceRanges: market.priceRanges }) === undefined ? undefined : opposite;", [T]),
 ('price: a crossed or locked book is priced (not refused before the cancels)', P, CROSSED, "void 0;", [T]),
 ('price: an empty opposite side is priced from the owner\'s own side (not refused before the cancels)', P,
  "      const opposite = far === 'ask' ? bid : ask;", "      const opposite = far === 'ask' ? bid ?? ask : ask ?? bid;", [T]),

 # ---- an order improvedbroccoli didn't place

 # ---- Kalshi's list lagging a cancel

 # ---- a improvedbroccoli order in flight

 # ---- the cancels, the wait and the read-back

 # ---- the re-read sizing
 ('size: a position that changed side after the cancels is closed', P, "      if (farAfter !== far) {", "      if (false) {", [T]),

 # ---- the answer

 # ---- the put-back
 ('put: the orders in flight are not counted', P, PUT_FLIGHT, "        if (false) {", [T]),
 ('put: an order is put back without closingOnly', P, "    closingOnly: true," + NL, "", [T]),

 # ---- the offers' life

 # ---- the deadlines

 # ---- the trading account (step 12b): asked once per Close and once per put-back, refused before anything is read, cancelled or sent

 # ---- core-control.ts: the wiring
 # (the ticket service is given the same book and watch lines, so the Close's are told by the `log:` line after them)

 # ---- core-control.ts: readMarketOrders

 # ---- core-control.ts: the stop
]

GROUPS = {
    'busy': "the busy flag the Close shares with the put-back (checked, set, cleared), the book watched for the action and released, a watch that throws",
    'close': "the close's intent: side, action, price, count, flagged as a close",
    'price': "the close's price: the slippage limit of the far side's best opposite price, and no price (refused before any cancel) for a crossed or locked book or an empty opposite side",
    'size': "the position read again after the cancels: sizing, flat, a side change refused, the basis the answer compares with",
    'put': "the put-back: the far side only, the totals (listed, in flight, placed), whole contracts, the position read before each order, closingOnly, each answer's effect",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
