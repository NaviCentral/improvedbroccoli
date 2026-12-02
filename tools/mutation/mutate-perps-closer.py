"""Mutation checks for the perps closes, part 5d-2, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/perps/closer.ts (tests: packages/core/src/perps/closer.test.ts): the perps phase's step 5d-2 (decisions 33, 37, 38,
41, 44 and 45; docs/perps-gateway.md, "5d-2: the closes"). The entry part's side of a close (the `closing` refusal, `cancelEntriesIn`,
`subaccountOf`) is mutate-perps-gateway.py's. What the entries aim at, one per rule whose failure would cost the most:
- nothing can close in a simulated run or another environment (decision 41), and a key held for cancels only sends nothing;
- the resting entries are cancelled first (decision 37);
- only the app's own position is closed (decision 45): the named subaccount's, else isolated ones, and cross only for decision 38;
- the request: reduce-only, immediate-or-cancel, `maker`, the right side, the close's limit price, never more than the close's own fills
  leave to close;
- the last look, the shared error alarm, the owner's alert after the third unfilled try, and the tries going on after it (decision 45);
- one close per market (a second ask joins it, and a decision 38 ask widens it), and `closing` while it runs.

Not entries, on purpose: the log lines' wording; the `within` and `sleep` plumbing (a read that never answers is the tests' timed-out case);
the defensive catches around the logger, the alarm and the alert.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
C = 'packages/core/src/perps/closer.ts'
T = 'packages/core/src/perps/closer.test.ts'

M = [
 # ---- what stops a close (decision 41)
 ('env: a non-production environment closes', C, "const cannotTrade = (): boolean => o.synthetic !== false || o.environment !== 'production';", "const cannotTrade = (): boolean => o.synthetic === true;", [T]),
 ('key: a key held for cancels only sends', C, "          } else if (!keyAllows()) {", "          } else if (false) {", [T]),
 ('last: the last look always lets it go', C, "mayStillSend: () => !stopped && !cannotTrade() && keyAllows(),", "mayStillSend: () => true,", [T]),
 # ---- the resting entries first (decision 37)
 ('cancel: the resting entries are not cancelled first', C, "      await within(() => o.cancelEntries(ticker), CANCEL_WAIT_MS);", "      await Promise.resolve();", [T]),
 # ---- the app's own position (decision 45)
 ("own: another subaccount's position is closed", C, "(p) => p.ticker === ticker && (p.subaccount === places.outside || p.subaccount === places.app) && Number.isSafeInteger(p.position) && p.position !== 0,", "(p) => p.ticker === ticker && Number.isSafeInteger(p.position) && p.position !== 0,", [T]),
 ("own: an outside close leaves the app's own position", C, "(p) => p.ticker === ticker && (p.subaccount === places.outside || p.subaccount === places.app) && Number.isSafeInteger(p.position) && p.position !== 0,", "(p) => p.ticker === ticker && (p.subaccount === places.outside || (places.outside === undefined && p.subaccount === places.app)) && Number.isSafeInteger(p.position) && p.position !== 0,", [T]),
 ("own: the app's own position goes before the outside one", C, "    return [...open.filter((p) => p.subaccount === places.outside), ...open.filter((p) => p.subaccount !== places.outside)];", "    return [...open.filter((p) => p.subaccount !== places.outside), ...open.filter((p) => p.subaccount === places.outside)];", [T]),
 ("own: the close names the app's subaccount, not the position's", C, "                subaccount: pos.subaccount," + NL, "                subaccount: places.app," + NL, [T]),
 ('own: the close names no subaccount', C, "                clientOrderId," + NL + "                subaccount: pos.subaccount," + NL, "                clientOrderId," + NL, [T]),
 ("own: with no subaccount of the app's, a close still runs", C, "    if (placesOf(ticker, r) === undefined) return noSubaccount();", "    if (placesOf(ticker, r) === undefined && Math.random() > 2) return noSubaccount();", [T]),
 ("own: a subaccount out of 1 to 63 is the app's", C, "    return isWholeIn(n, FIRST_SUBACCOUNT, LAST_SUBACCOUNT) ? n : undefined;", "    return isWholeIn(n, PRIMARY_SUBACCOUNT, 4095) ? n : undefined;", [T]),
 ("outside: an outside close goes in the app's subaccount", C, "        if (isWholeIn(named, PRIMARY_SUBACCOUNT, LAST_SUBACCOUNT) && named !== app) r.outsideAt = named;", "        if (isWholeIn(named, PRIMARY_SUBACCOUNT, LAST_SUBACCOUNT) && named !== app && Math.random() > 2) r.outsideAt = named;", [T]),
 ('outside: the primary is never closed in', C, "        if (isWholeIn(named, PRIMARY_SUBACCOUNT, LAST_SUBACCOUNT) && named !== app) r.outsideAt = named;", "        if (isWholeIn(named, FIRST_SUBACCOUNT, LAST_SUBACCOUNT) && named !== app) r.outsideAt = named;", [T]),
 ("outside: a subaccount an order can't name is closed in", C, "        if (isWholeIn(named, PRIMARY_SUBACCOUNT, LAST_SUBACCOUNT) && named !== app) r.outsideAt = named;", "        if (isWholeIn(named, PRIMARY_SUBACCOUNT, 4095) && named !== app) r.outsideAt = named;", [T]),
 ("outside: an outside close reads the app's subaccount", C, "(places.outside !== undefined ? o.positionsInMarket(ticker) : o.reads.positions())", "o.reads.positions()", [T]),
 ("outside: the outside subaccount is asked again at every try", C, "      if (r.outsideAt === undefined) {" + NL + "        let named: number | undefined;", "      if (true) {" + NL + "        let named: number | undefined;", [T]),
 ('outside: an ordinary close reads every subaccount', C, "(places.outside !== undefined ? o.positionsInMarket(ticker) : o.reads.positions())", "o.positionsInMarket(ticker)", [T]),
 # ---- the outside close's cap (the owner's 130a)
 ('cap: the outside position is taken whole', C, "      if (x.subaccount !== places.outside) return Infinity;", "      return Infinity;", [T]),
 ("cap: the app's own position is capped too", C, "      if (x.subaccount !== places.outside) return Infinity;" + NL, "", [T]),
 ('cap: the net is asked at every try', C, "      let net = nets.get(x.subaccount);", "      let net: number | undefined;", [T]),
 ('cap: the other side is closed too', C, "      return (net > 0 && x.position > 0) || (net < 0 && x.position < 0) ? Math.abs(net) : 0;", "      return Math.abs(net);", [T]),
 ('cap: a short net is never closed', C, "      return (net > 0 && x.position > 0) || (net < 0 && x.position < 0) ? Math.abs(net) : 0;", "      return net > 0 && x.position > 0 ? Math.abs(net) : 0;", [T]),
 ('cap: the target is the whole position', C, "              g = { target: Math.min(size, cap), filled: 0, cap };", "              g = { target: size, filled: 0, cap };", [T]),
 ('cap: the lag adjustment passes the cap', C, "            if (left > 0) g.target = Math.min(g.cap, g.filled + Math.min(size, left));", "            if (left > 0) g.target = g.filled + Math.min(size, left);", [T]),
 ('cap: the lag fallback ignores the cap', C, "              return g === undefined || g.filled < g.cap;", "              return true;", [T]),
 ("cap: a position the close may not take is the app's", C, "          const mine = shown.filter((x) => capOf(x, places) > 0);", "          const mine = shown;", [T]),
 ("join: an outside ask joining keeps to the app's subaccount", C, "      if (why === 'outside-subaccount') existing.outside = true;" + NL, "", [T]),
 ("join: a stop's ask is an outside close", C, "      outside: why === 'outside-subaccount',", "      outside: why !== 'outside-subaccount',", [T]),
 # ---- the request
 ('request: the close is not reduce-only', C, "              reduceOnly: true,", "              reduceOnly: false,", [T]),
 ('request: the close rests', C, "              timeInForce: 'immediate_or_cancel',", "              timeInForce: 'good_till_canceled',", [T]),
 ("request: the close cancels itself at a cross with the account's own order", C, "              selfTradePrevention: 'maker',", "              selfTradePrevention: 'taker_at_cross',", [T]),
 ('request: a long is closed by a bid', C, "const side = pos.position > 0 ? 'ask' : 'bid';", "const side = pos.position > 0 ? 'bid' : 'ask';", [T]),
 ("request: the close goes at the other side's limit", C, "const price = closeLimitPrice(side, market);", "const price = closeLimitPrice(side === 'ask' ? 'bid' : 'ask', market);", [T]),
 ("request: the close is for more than its own fills leave", C, "const count = Math.min(size, g.target - g.filled);", "const count = size;", [T]),
 ('whole: a whole fill tries again', C, "                  filled >= count &&" + NL, "                  false &&" + NL, [T]),
 # ---- a read lags (the entry part's 87a): none shown ends the close only when the entry part knows of none, or after LAG_MAX_MS
 ('lag: a read showing none ends the close at once', C, "            if (lagging) {" + NL + "              waited = true;", "            if (false) {" + NL + "              waited = true;", [T]),
 ('lag: the lag never ends', C, "const lagging = known > 0 && clock() - startedMs < LAG_MAX_MS;", "const lagging = known > 0;", [T]),
 ('lag: what is left ignores the known position', C, "            left = known;", "            left = 0;", [T]),
 ('waited: a pass waiting out a lagging read counts as a try', C, "      if (!waited) tries++;", "      tries++;", [T]),
 ("report: the entry part isn't told of a close's fills", C, "                  o.noteCloseFill?.(clientOrderId, filled);", "                  void filled;", [T]),
 ('lag: a covered position shown is not closed for what the app knows is left', C, "          if (pos === undefined && lagging) {" + NL + "            pos = mine.find((x) => {", "          if (false) {" + NL + "            pos = mine.find((x) => {", [T]),
 ('lag: a whole fill ends the close though the app knows of more', C, "                  !(knownSize() > 0 && clock() - startedMs < LAG_MAX_MS)" + NL, "                  true" + NL, [T]),
 ('several: only the first position is closed', C, "return g === undefined || g.filled < g.target;", "return true;", [T]),
 # ---- the alarm, the alert and the tries (decision 45)
 ('alarm: a refusal Kalshi gave is not counted', C, "if (outcome.kind === 'unknown' || outcome.status !== 0) {", "if (outcome.kind === 'unknown') {", [T]),
 ('alert: the owner is never alerted', C, "          o.alert('close-not-filling');" + NL, "", [T]),
 ('tries: the close stops after the quick tries', C, "    while (!stopped) {", "    while (!stopped && tries < QUICK_TRIES) {", [T]),
 # ---- one close per market
 ('join: a second ask starts a second close', C, "    if (existing !== undefined) {", "    if (false) {", [T]),
 ('closing: a close under way is never told', C, "      return runs.has(ticker);", "      return false;", [T]),
 # ---- decision 51's 136a: the stops left on a flat position, read 3 s after a close ends flat
 ('flat: a close that ends flat reads no stops', C, "      .then((result) => (result.kind === 'closed' ? readStopsLeft(ticker) : undefined))", "      .then(() => undefined)", [T]),
 ('flat: a close that ends otherwise reads the stops too', C, "      .then((result) => (result.kind === 'closed' ? readStopsLeft(ticker) : undefined))", "      .then(() => readStopsLeft(ticker))", [T]),
 ('flat: the read comes at once', C, "    await sleep(FLAT_STOP_READ_MS);" + NL, "", [T]),
 ('flat: the read is in the primary', C, "o.orders.getCrossExitTriggers(ticker, { subaccount })", "o.orders.getCrossExitTriggers(ticker, { subaccount: 0 })", [T]),
 ("flat: a stop pending on its entry isn't one left", C, "    const left = read !== TIMED_OUT && read.kind === 'ok' && read.triggers.some((t) => t.status === 'active' || t.status === 'pending_on_entry');", "    const left = read !== TIMED_OUT && read.kind === 'ok' && read.triggers.some((t) => t.status === 'active');", [T]),
 ('flat: an ended stop counts as left', C, "    const left = read !== TIMED_OUT && read.kind === 'ok' && read.triggers.some((t) => t.status === 'active' || t.status === 'pending_on_entry');", "    const left = read !== TIMED_OUT && read.kind === 'ok' && read.triggers.length > 0;", [T]),
 ('flat: a read with one unread says none is left', C, " || read.kind !== 'ok' || read.skipped > 0 || read.triggers.some(", " || read.kind !== 'ok' || read.triggers.some(", [T]),
 ("flat: a position the entry part knows of doesn't stop the line", C, "    if (typeof known === 'number' && known !== 0) {", "    if (typeof known === 'number' && known !== 0 && Math.random() > 2) {", [T]),
 ('flat: a close that ends after stop() arms the read', C, "    if (subaccount === undefined || stopped) return;", "    if (subaccount === undefined) return;", [T]),
 ("flat: a stop Kalshi calls unknown counts as none left", C, " || read.skipped > 0 || read.triggers.some((t) => t.status === 'unknown');", " || read.skipped > 0;", [T]),
 ('flat: a stop before the read still reads', C, "    await sleep(FLAT_STOP_READ_MS);" + NL + "    if (stopped) return;" + NL, "    await sleep(FLAT_STOP_READ_MS);" + NL, [T]),
 ('flat: 5 s after', C, "export const FLAT_STOP_READ_MS = 3_000;", "export const FLAT_STOP_READ_MS = 5_000;", [T])
]

GROUPS = {
    'env': 'nothing closes in a simulated run or another environment (decision 41)',
    'key': 'a key held for cancels only sends nothing',
    'last': "the create's last look",
    'cancel': 'the resting entries are cancelled first (decision 37)',
    'own': "only the app's own position is closed: the one in its subaccount, which the close names; with none, no close (decisions 45 and 50)",
    'join': "one close per market; an outside ask moves it to the subaccount the feed named (decision 50's 120a)",
    'cap': "an outside close takes at most what the app's own fills put there, on the position's side, the net asked once a close (the owner's 130a)",
    'outside': "a position of the app's outside its subaccount is closed where the feed named it, 0 to 63, read from every subaccount's positions in the market (decision 49, 120a)",
    'request': 'the close: reduce-only, immediate-or-cancel, maker, the right side and limit, never more than its fills leave',
    'whole': 'a whole fill ends the close',
    'alarm': 'a refusal Kalshi gave counts toward the shared error alarm',
    'alert': "the owner is alerted after the third unfilled try (decision 45)",
    'tries': 'the close goes on trying after the alert (decisions 37 and 45)',
    'closing': 'a close under way is told, so entries there are refused',
    'lag': "a read showing no position ends the close only when the entry part knows of none, or after LAG_MAX_MS (its 87a)",
    'flat': "3 s after a close ends flat, one read of the market's stops in the app's subaccount and one line: left, none, unread, or a position known (decision 51's 136a)",
    'several': "several positions of the app's are closed in turn",
    'waited': 'a pass waiting out a lagging read is not a try (94a)',
    'report': "the close's fills are told to the entry part (93a)",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
