"""Mutation checks for the perps money path (decisions 12 to 15 and 30 to 32), a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/kalshi/margin-account.ts (tests: margin-account.test.ts), packages/core/src/perps/account-check.ts (tests: account-check.test.ts),
packages/core/src/live/private-margin-feed.ts and private-margin-messages.ts (tests: private-margin-feed.test.ts), and the margin feed's wiring in
packages/core/src/core-control.ts (test: core-control.test.ts, "the perps account check"): the perps phase's step 3 so far. The rules are those files' headers and docs/kalshi-facts.md, "Perpetuals: orders, exit triggers and the account".
What the entries aim at, one per rule whose failure would cost the most:
- the account reads fail closed: a position, a subaccount's balance or a fee rate that can't be read refuses the whole reply, never left out
  (a gateway that saw fewer positions than there are, or no fee where there is one, could let through what decision 30's limits refuse);
- the positions are read with no `subaccount`, so a position in a market's isolated subaccount (64 to 4095) is included;
- nothing is sent without a read key;
- the account check never says a line for, or signs another read with, a key that is no longer held;
- the margin feed signs its handshake for the margin path and reads with the margin readers; a margin fill's side is a book side,
  its position after the fill keeps its sign, and a subaccount past 4095 is unreadable;
- the core gives the margin feed each read key, stops it at the shutdown, and never builds it in a simulated run.

Added with the perps phase's step 3 (2026-11-30): 7 entries; the margin feed's on the same day (15).
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
ACC = 'packages/core/src/kalshi/margin-account.ts'
CHECK = 'packages/core/src/perps/account-check.ts'
T_ACC = 'packages/core/src/kalshi/margin-account.test.ts'
T_CHECK = 'packages/core/src/perps/account-check.test.ts'
FEED = 'packages/core/src/live/private-margin-feed.ts'
MSG = 'packages/core/src/live/private-margin-messages.ts'
CC = 'packages/core/src/core-control.ts'
T_FEED = 'packages/core/src/live/private-margin-feed.test.ts'
T_CC = 'packages/core/src/core-control.test.ts'

M = [
 # ---- margin-account.ts: fail closed
 ('account: a position that cannot be read is left out', ACC,
  "  return list.map(parsePerpPosition);",
  "  return list.flatMap((v) => { try { return [parsePerpPosition(v)]; } catch { return []; } });", [T_ACC]),
 ('account: a subaccount balance that cannot be read is left out', ACC,
  "    subaccounts: list.map(parsePerpSubaccountBalance),",
  "    subaccounts: list.flatMap((v) => { try { return [parsePerpSubaccountBalance(v)]; } catch { return []; } }),", [T_ACC]),
 ('account: a fee rate that cannot be read is left out', ACC,
  "    if (text === null) throw new TypeError(`${what}: a rate is not a usable number`);",
  "    if (text === null) continue;", [T_ACC]),
 ('account: positions are read for the primary account only, leaving out isolated ones', ACC,
  "await get('/margin/positions', { ticker: q.ticker }, auth, opts)",
  "await get('/margin/positions', { ticker: q.ticker, subaccount: 0 }, auth, opts)", [T_ACC]),
 ('account: a read is sent without a read key', ACC,
  "    checkAuth(auth);" + NL,
  "", [T_ACC]),

 # ---- account-check.ts
 ('check: a run says its lines after the keys changed', CHECK,
  "    if (!current()) return;" + NL + "    for (const l of lines) say(l);",
  "    for (const l of lines) say(l);", [T_CHECK]),
 ('check: a run goes on reading with a key no longer held', CHECK,
  "    const current = (): boolean => !stopped && gen === generation;",
  "    const current = (): boolean => true;", [T_CHECK]),

 # ---- the margin feed
 ('feed: the margin handshake is signed for the event path', FEED,
  "export const MARGIN_SIGNED_PATH = '/trade-api/ws/v2/margin';",
  "export const MARGIN_SIGNED_PATH = '/trade-api/ws/v2';", [T_FEED]),
 ('feed: the margin feed reads with the event readers', FEED,
  "    parse: parseMarginPrivateMessage," + NL,
  "", [T_FEED]),
 ('feed: a margin fill or order side other than bid or ask is read', MSG,
  "  if (v === 'bid' || v === 'ask') return v;",
  "  if (typeof v === 'string') return v as BookSide;", [T_FEED]),
 ('feed: a short position after a fill is refused or read as long', MSG,
  "const position = decimalAt(QUANTITY_SCALE, false);",
  "const position = decimalAt(QUANTITY_SCALE, true);", [T_FEED]),
 ('feed: a subaccount past 4095 is read', MSG,
  "  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 4095) return v;",
  "  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v;", [T_FEED]),
 ('core: the margin feed is not given a later read key', CC,
  "              perpsAccountCheck?.keysChanged();" + NL + "              marginFeedKeys();",
  "              perpsAccountCheck?.keysChanged();", [T_CC]),
 ('core: a simulated run builds the margin feed', CC,
  "        if (!synthetic) startMarginFeed();",
  "        startMarginFeed();", [T_CC]),
 ('core: the margin feed is not stopped at the shutdown', CC,
  "      marginFeed?.stop();" + NL,
  "", [T_CC]),
]

GROUPS = {
    'account': 'the margin account reads fail closed, include isolated positions, and need a read key',
    'check': "the account check speaks only for the key held now",
    'feed': 'the margin feed signs for its path, reads with its own readers, and reads a fill exactly',
    'core': 'the core gives the margin feed each read key, stops it, and never builds it in a simulated run',
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
