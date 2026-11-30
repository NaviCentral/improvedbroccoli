"""Mutation checks for the gateway's live-feed guard (its private feed and book halves), the slippage limit and check 11's book rule, and the take's limit
in the ticket, a guarded path (the order gateway's checks): each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/gateway/price-band.ts (`SLIPPAGE_TICKS`, `ticksLimit`, `slippageBase`, `judgeSlippage`, `bookReadable`; test: price-band.test.ts),
and, in packages/core/src/gateway/gateway.ts, step 9c-ii's private feed and book guards (`privateFeedGuard`, `bookGuard`), check 11 (the book guarded again
after the last read, then `judgeSlippage` for a take or a close and `bookReadable` for a resting order) and check 13's would-cross for a post-only resting order
(tests: gateway-book.test.ts, gateway-take.test.ts, gateway-close.test.ts, gateway-confirm-band.test.ts).
It covers packages/core/src/ticket/ticket-band.ts too: `takeLimit`, the take's limit the ticket hands the gateway (tests: ticket-band.test.ts, ticket-service.test.ts),
and, in packages/core/src/ticket/ticket-service.ts, `take`'s intent with that limit as its price and `place`'s post-only toggle (only exactly `false` drops
post-only) (test: ticket-service.test.ts).
The rest of `checkAndCommit` is mutate-gateway-checks.py's and mutate-gateway-state.py's (`privateLive() !== true`, the older checks' order). The rules are
price-band.ts's header, ticket-band.ts's header, gateway.ts's header (checks 8, 11 and 13), docs/order-entry.md, and fluffyfiesta's decisions 15 (cuts 3 and 4), 26 points 3 and 4, and 28.
What the entries aim at (each names its own tests):
- 'slippage' (price-band.ts): `SLIPPAGE_TICKS` (3: tried at 4), `ticksLimit` counting the grid's prices and not every price, `judgeSlippage`'s limit not
  strict (`<=` and `>=`: at the limit is `ok`), its empty opposite side refused (`nothing-to-fill`, never `ok`), and `slippageLimit`'s best price off
  the grid refused (undefined, so check 11's `off-grid`);
- 'base' (price-band.ts): `slippageBase` the better for the owner of the price shown and the best opposite price, not the opposite price alone;
- 'readable' (price-band.ts): `bookReadable` refuses a side that is neither a price nor null (a $0 bid, a $1 ask, a non-number) and a crossed or
  locked book;
- 'private' and 'book' (gateway.ts): the private feed's guard (a throw refuses) and the book guard (a book not watched refuses);
- 'check 11' (gateway.ts): the slippage verdict refuses a take or a close, an `unreadable` verdict is `book-not-live`, and a resting order on a book that
  can't be read is refused `book-not-live`;
- 'check 13' (gateway.ts): a post-only resting order that would cross is refused (one sent without post-only is not judged there: fluffyfiesta's decision 15 cut 4);
- 'take limit' (ticket-band.ts, ticket-service.ts): the limit applied to the base (the base is not the price sent), an empty opposite side
  `nothing-to-fill`, and the limit handed to the gateway as the take's price (not the price shown);
- 'post-only' (ticket-service.ts): `place` hands the gateway `postOnly: false` only when told exactly `false`, so an absent toggle stays post-only
  (fluffyfiesta's decision 15 cut 4, fail closed).

Not entries, on purpose (no test could see a difference, or each of two guards covers the other):
- `Number.isFinite(ms)` in `heardLately` and `typeof ms === 'number'` with it: NaN and the infinities fail `ms >= 0 && ms <= FEED_SILENCE_LIMIT_MS`, and
  `Number.isFinite` does not convert strings, so each covers the other;
- `typeof b !== 'object' ||` in `bookGuard`: a string, a number or a boolean has no `feedLive` that is exactly true;
- `typeof p === 'number' &&` in `isPrice`: `Number.isSafeInteger` does not convert, so it is false for anything but a number;
- `Number.isSafeInteger(p)` as `Number.isInteger(p)`: the bounds 1 and 9999 keep any integer within safe range;
- the walk's lower and upper bounds in `ticksLimit` taken away altogether (a bid or an ask with fewer than 3 grid prices beyond it would walk for ever: a
  hang, not a detection a test can name);
- `ticksLimit`'s `found === SLIPPAGE_TICKS` as `found === SLIPPAGE_TICKS - 1` or `+ 1`: the same as the constant changed, which is an entry;
- check 13's `|| amendOf !== undefined` (a move is would-cross whatever post-only says, fluffyfiesta's decision 29 point 1) and the move's subject's `postOnly: true` in
  `checkMove`: each covers the other, so either alone removed changes nothing a test can see (the move's would-cross tests,
  gateway-amend-money.test.ts, catch both removed together).

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.

Cut to the money path by Kenning's decision 22: 10 entries, one per rule that guards money; Kenning's decision 69 added 7, and fluffyfiesta's decision 15 cut 1 took one: 16 entries.
fluffyfiesta's decision 15 cuts 3 and 2 (fluffyfiesta's decision 28) took 13 entries: the bands' 2, `behind`'s 3 (its own 2 and check 11's), the fall-backs' 2, check 11's band, its 2
asks and the ask noted, the at-once band, and the crossing order that reached the ask (no order is asked about any more), with the band helpers (decision
28 point 5); they added 11 for the slippage limit, check 11's book rule and the take's limit: 14 entries. Their fresh-eyes reviews added 3: the other half
of `bookReadable`'s rule (a side that is not a price), `slippageLimit`'s best price off the grid, and the take's limit as the price handed to the
gateway: 17 entries.
fluffyfiesta's decision 15 cut 4 (post-only as a toggle, fluffyfiesta's decision 28 point 4): check 13 refuses only a post-only order that crosses, so 'check 13: a resting order
that crosses is let through' is re-anchored on `postOnly && wouldCross(`, changing what it changed: 17 entries. The toggle's own lines (the subject,
the request, the resend) are mutate-gateway-checks.py's, -send.py's and -resend.py's. Its fresh-eyes review added 1: the ticket service's toggle
handed on only when exactly `false` (an absent toggle stays post-only): 18 entries.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
PB = 'packages/core/src/gateway/price-band.ts'
G = 'packages/core/src/gateway/gateway.ts'
TKB = 'packages/core/src/ticket/ticket-band.ts'
TSV = 'packages/core/src/ticket/ticket-service.ts'
TP = 'packages/core/src/gateway/price-band.test.ts'
TB = 'packages/core/src/gateway/gateway-book.test.ts'
TC = 'packages/core/src/gateway/gateway-close.test.ts'
TCB = 'packages/core/src/gateway/gateway-confirm-band.test.ts'  # a resting order that would cross is refused would-cross (the file keeps its name)
TT = 'packages/core/src/gateway/gateway-take.test.ts'
TKT = 'packages/core/src/ticket/ticket-band.test.ts'
TKS = 'packages/core/src/ticket/ticket-service.test.ts'


def L(*lines):
    """The lines joined with a line break."""
    return NL.join(lines)


# ---- price-band.ts: the slippage limit (fluffyfiesta's decision 26 point 3, fluffyfiesta's decision 28 points 1 and 3)
JUDGE_LIMIT = "(i.bookSide === 'ask' ? i.yesPrice >= limit : i.yesPrice <= limit) ? 'ok' : 'slippage'"
GRID_BEST = "  if (priceValidity(i.best, ranges) !== 'valid') return undefined;" + NL
BOOK_SIDES = "  if ((bid !== null && !isPrice(bid)) || (ask !== null && !isPrice(ask))) return false;" + NL
BASE_LINE = "  return i.bookSide === 'bid' ? Math.min(i.shown, opposite) : Math.max(i.shown, opposite);"

# ---- gateway.ts
PRIV_CATCH = L("    } catch {", "      return 'private-feed-down';", "    }", "  };")
# check 11: a take's or a close's verdict, and a resting order's book rule
VERDICT_REFUSE = "      if (verdict !== 'ok') return { refused: verdict };"
UNREADABLE = "      if (verdict === 'unreadable') return { refused: 'book-not-live' };"
RESTING_READABLE = "    } else if (!bookReadable({ bestBid: book.bestBid, bestAsk: book.bestAsk })) {"
# check 13: only a post-only resting order is judged (fluffyfiesta's decision 15 cut 4)
CROSS_BOOK = "bestBid: book.bestBid, bestAsk: book.bestAsk })"
# a move (fluffyfiesta's decision 29 point 1) is judged would-cross whatever post-only says: its `|| amendOf !== undefined` term (see "Not entries" for why it has no entry of its own)
CROSS_COND = "    } else if ((postOnly || amendOf !== undefined) && wouldCross({ bookSide, yesPrice, " + CROSS_BOOK + ") {"

# ---- ticket-band.ts: the take's limit
TAKE_LIMIT = "    const limit = base === undefined ? undefined : slippageLimit({ bookSide: i.bookSide, best: base, priceRanges: i.priceRanges });"
TAKE_EMPTY = "    if ((i.bookSide === 'bid' ? ask : bid) === null) return { kind: 'nothing-to-fill' };" + NL
# ---- ticket-service.ts: the take's intent to the gateway carries the limit as its price
TAKE_SENT = "        price: limit,"
# ---- ticket-service.ts: place's toggle, handed on only when exactly `false` (fluffyfiesta's decision 15 cut 4)
TOGGLE_SENT = "        ...(postOnly === false ? { postOnly: false } : {}),"

M = [
 # ---- price-band.ts: the slippage limit
 ('slippage: the limit is 4 ticks', PB, "export const SLIPPAGE_TICKS = 3;", "export const SLIPPAGE_TICKS = 4;", [TP]),
 ("slippage: the walk counts every price, not the grid's prices", PB, "    if (priceValidity(p, ranges) !== 'valid') continue;" + NL, "", [TP]),
 ('slippage: a price at the limit is slippage (`<=` and `>=` made strict)', PB, JUDGE_LIMIT, JUDGE_LIMIT.replace('>= limit', '> limit').replace('<= limit', '< limit'), [TP, TT, TC]),
 ('slippage: an empty opposite side passes', PB, "  if (opposite === null) return 'nothing-to-fill';", "  if (opposite === null) return 'ok';", [TP, TT]),
 ('slippage: a best price off the grid gives a limit (not undefined, so check 11 is not off-grid)', PB, GRID_BEST, "", [TP, TT]),
 ('base: the best opposite price alone, not the better of it and the price shown', PB, BASE_LINE, "  return opposite;", [TP, TKT]),
 ('readable: a crossed or locked book is readable', PB, "  return bid === null || ask === null || bid < ask;", "  return true;", [TP, TB]),
 ('readable: a side that is neither a price nor null is readable (a $0 bid, a $1 ask, a non-number)', PB, BOOK_SIDES, "", [TP, TB]),
 # ---- gateway.ts: the private feed's guard
 ('private: a throw passes', G, PRIV_CATCH, PRIV_CATCH.replace("return 'private-feed-down';", "return undefined;"), [TB]),
 # ---- gateway.ts: the book guard
 ('book: a book that is not watched is not refused', G, "    if (b === undefined) return { refused: 'book-not-watched' };" + NL, "", [TB]),
 # ---- gateway.ts: check 11
 ('check 11: the slippage limit is not judged for a take or a close (its verdict refuses nothing)', G, VERDICT_REFUSE + NL, "", [TT, TC]),
 ('check 11: an unreadable book is handed on as `unreadable`, not `book-not-live`', G, UNREADABLE + NL, "", [TT, TC]),
 ("check 11: a resting order on a book that can't be read is not refused", G, RESTING_READABLE, "    } else if (false) {", [TB]),
 # ---- gateway.ts: check 13, would-cross
 ('check 13: a resting order that crosses is let through', G, CROSS_COND, "    } else if (false) {", [TC, TCB]),
 # ---- ticket-band.ts: the take's limit
 ('take limit: the base is sent as the price (the limit not applied)', TKB, TAKE_LIMIT, "    const limit = base;", [TKT, TKS]),
 ('take limit: an empty opposite side is not refused nothing-to-fill', TKB, TAKE_EMPTY, "", [TKT, TKS]),
 # ---- ticket-service.ts: the price handed to the gateway
 ('take limit: the gateway is handed the price shown, not the limit', TSV, TAKE_SENT, "        price: intent.price,", [TKS]),
 # ---- ticket-service.ts: the post-only toggle handed to the gateway
 ('post-only: an absent toggle drops post-only (`postOnly === false ?` as `postOnly !== true ?`)', TSV, TOGGLE_SENT, TOGGLE_SENT.replace('postOnly === false ?', 'postOnly !== true ?'), [TKS]),
]

GROUPS = {
    'slippage': "the slippage limit (price-band.ts): SLIPPAGE_TICKS at 3, the walk counting grid prices, judgeSlippage's limit not strict, an empty opposite side nothing-to-fill, a best price off the grid undefined",
    'base': "slippageBase: the better for the owner of the price shown and the best opposite price now, not the opposite price alone",
    'readable': "bookReadable: a side that is neither a price nor null, or a crossed or locked book, is not readable",
    'private': "the private feed's guard: a throw refuses (private-feed-down)",
    'book': "the book guard: a book that is not watched is refused",
    'check 11': "the book guarded again after the last read: a take or a close refused by its slippage verdict, unreadable as book-not-live, a resting order refused on a book that can't be read",
    'check 13': "would-cross for a post-only resting order (judged on check 11's book)",
    'take limit': "ticket-band.ts takeLimit: the slippage limit applied to the base, an empty opposite side refused nothing-to-fill; ticket-service.ts take: the limit handed to the gateway as the price",
    'post-only': "ticket-service.ts place: postOnly: false handed to the gateway only when told exactly false (an absent toggle stays post-only)",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
