"""Mutation checks for the perps money path (decisions 12 to 15 and 30 to 32), a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/kalshi/margin-account.ts (tests: margin-account.test.ts) and packages/core/src/perps/account-check.ts (tests: account-check.test.ts),
the perps phase's step 3 so far. The rules are those files' headers and docs/kalshi-facts.md, "Perpetuals: orders, exit triggers and the account".
What the entries aim at, one per rule whose failure would cost the most:
- the account reads fail closed: a position, a subaccount's balance or a fee rate that can't be read refuses the whole reply, never left out
  (a gateway that saw fewer positions than there are, or no fee where there is one, could let through what decision 30's limits refuse);
- the positions are read with no `subaccount`, so a position in a market's isolated subaccount (64 to 4095) is included;
- nothing is sent without a read key;
- the account check never says a line for, or signs another read with, a key that is no longer held.

Added with the perps phase's step 3 (2026-11-30): 7 entries.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
ACC = 'packages/core/src/kalshi/margin-account.ts'
CHECK = 'packages/core/src/perps/account-check.ts'
T_ACC = 'packages/core/src/kalshi/margin-account.test.ts'
T_CHECK = 'packages/core/src/perps/account-check.test.ts'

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
]

GROUPS = {
    'account': 'the margin account reads fail closed, include isolated positions, and need a read key',
    'check': "the account check speaks only for the key held now",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
