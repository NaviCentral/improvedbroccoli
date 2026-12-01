"""Mutation checks for the perps money path (decisions 12 to 15 and 30 to 32), a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/kalshi/margin-account.ts (tests: margin-account.test.ts), packages/core/src/perps/account-check.ts (tests: account-check.test.ts),
packages/core/src/live/private-margin-feed.ts and private-margin-messages.ts (tests: private-margin-feed.test.ts), and the margin feed's wiring in
packages/core/src/core-control.ts (test: core-control.test.ts, "the perps account check"): the perps phase's step 3; and the perps order client,
packages/core/src/kalshi/orders-margin.ts (tests: orders-margin.test.ts): step 4. The rules are those files' headers and docs/kalshi-facts.md, "Perpetuals: orders, exit triggers and the account".
What the entries aim at, one per rule whose failure would cost the most:
- the account reads fail closed: a position, a subaccount's balance or a fee rate that can't be read refuses the whole reply, never left out
  (a gateway that saw fewer positions than there are, or no fee where there is one, could let through what decision 30's limits refuse);
- the positions are read with no `subaccount`, so a position in a market's isolated subaccount (64 to 4095) is included;
- nothing is sent without a read key;
- the account check never says a line for, or signs another read with, a key that is no longer held;
- the margin feed signs its handshake for the margin path and reads with the margin readers; a margin fill's side is a book side,
  its position after the fill keeps its sign, and a subaccount past 4095 is unreadable;
- the core gives the margin feed each read key, stops it at the shutdown, and never builds it in a simulated run;
- the order client: a create is never read as refused when it may have been placed (an unknown-outcome code, a body that failed mid-read,
  an order already holding its ID), nor as placed with what it can't read or what doesn't match it; it signs with the key held at send
  time, and only one that may place orders; nothing is sent in a synthetic run, nor a request Kalshi would round or misread (a list time
  in milliseconds included); an amend's count is the order's total; a decrease sends `reduce_to`; an answer about another order is never
  taken; a not-found or refusal after a lost attempt is unknown, for a cancel and a decrease; the reads use the read key.

Added with the perps phase's step 3 (2026-11-30): 7 entries; the margin feed's on the same day (15); the order client's (step 4) on the same
day (44).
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
ORD = 'packages/core/src/kalshi/orders-margin.ts'
T_ORD = 'packages/core/src/kalshi/orders-margin.test.ts'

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

 # ---- orders-margin.ts: the perps order client (step 4)
 ('orders: a create refused with an unknown-outcome code is read as refused', ORD,
  "    if (REFUSAL_STATUSES.has(wire.status) && !outcomeUnknown(wire.status, wire.body)) {",
  "    if (REFUSAL_STATUSES.has(wire.status)) {", [T_ORD]),
 ('orders: a create answered 500 is read as refused', ORD,
  "new Set([400, 401, 403, 404, 409, 429]);",
  "new Set([400, 401, 403, 404, 409, 429, 500]);", [T_ORD]),
 ("orders: a 201 that can't say what rests is read as placed with nothing resting", ORD,
  "        const remaining = isRecord(parsed) ? countOf(parsed.remaining_count) : null;" + NL + "        if (!isRecord(parsed) || typeof orderId",
  "        const remaining = isRecord(parsed) ? (countOf(parsed.remaining_count) ?? 0) : null;" + NL + "        if (!isRecord(parsed) || typeof orderId", [T_ORD]),
 ('orders: a create signs with the key held when it was queued', ORD,
  "() => send('POST', '/margin/orders', placeKey, body)",
  "() => send('POST', '/margin/orders', () => early, body)", [T_ORD]),
 ('orders: a key that may not place orders places them', ORD,
  "(o.synthetic ? 'synthetic' : mayPlace() ? writeKey() : 'no-trading-key');",
  "(o.synthetic ? 'synthetic' : writeKey());", [T_ORD]),
 ('orders: ordersAllowed is taken as true when merely truthy', ORD,
  "      return (o.ordersAllowed() as unknown) === true;",
  "      return Boolean(o.ordersAllowed());", [T_ORD]),
 ('orders: a synthetic run sends a cancel', ORD,
  "  const writeKey = (): TradingKey | MarginLocalRefusal => (o.synthetic ? 'synthetic' : (safeKey(o.tradingKey) ?? 'no-trading-key'));",
  "  const writeKey = (): TradingKey | MarginLocalRefusal => safeKey(o.tradingKey) ?? 'no-trading-key';", [T_ORD]),
 ('orders: mayStillSend is taken as true when merely truthy', ORD,
  "            still = (mayStillSend() as unknown) === true;",
  "            still = Boolean(mayStillSend());", [T_ORD]),
 ('orders: reduce_only is sent with good_till_canceled', ORD,
  "      if (r.reduceOnly && r.timeInForce === 'good_till_canceled') return refusedLocally('create', 'bad-request');" + NL,
  "", [T_ORD]),
 ('orders: a price finer than $0.0001 is sent, rounded', ORD,
  " && v <= MAX_MARGIN_PRICE && v % 100 === 0;",
  " && v <= MAX_MARGIN_PRICE;", [T_ORD]),
 ('orders: a subaccount past 4095 is sent', ORD,
  "const MAX_SUBACCOUNT = 4095;",
  "const MAX_SUBACCOUNT = 4096;", [T_ORD]),
 ("orders: an amend's count is what should rest, not the order's total", ORD,
  "        count: marginCountText(total),",
  "        count: marginCountText(r.remainingCount),", [T_ORD]),
 ('orders: an amend answer about another order is taken', ORD,
  "        if (wire.status !== 200 || !isRecord(parsed) || parsed.order_id !== orderId) {",
  "        if (wire.status !== 200 || !isRecord(parsed)) {", [T_ORD]),
 ("orders: an amend answer's absent count is read as 0", ORD,
  "          if (v === undefined || v === null) continue;",
  "          if (v === undefined || v === null) { amended[field] = 0; continue; }", [T_ORD]),
 ("orders: an amend answer counting more than was asked to rest, within the order's total, is taken", ORD,
  "        if ((amended.filledByAmend ?? 0) + (amended.remainingCount ?? 0) > askedRemaining) {",
  "        if ((amended.filledByAmend ?? 0) + (amended.remainingCount ?? 0) > total) {", [T_ORD]),
 ('orders: a decrease sends reduce_by, which a resend would take off twice', ORD,
  "      const body = { reduce_to: marginCountText(reduceTo) };",
  "      const body = { reduce_by: marginCountText(reduceTo) };", [T_ORD]),
 ('orders: a cancel answer about another order is taken', ORD,
  "        if (!isRecord(parsed) || parsed.order_id !== orderId || reducedBy === null) {",
  "        if (!isRecord(parsed) || reducedBy === null) {", [T_ORD]),
 ('orders: a not-found after a lost attempt is read as not-found', ORD,
  "    const code = codeOf(answer.status, answer.body);" + NL + "    if (lost) {",
  "    const code = codeOf(answer.status, answer.body);" + NL + "    if (lost && code !== 'not_found') {", [T_ORD]),
 ('orders: a refusal after a lost attempt is read as refused', ORD,
  "    const code = codeOf(answer.status, answer.body);" + NL + "    if (lost) {",
  "    const code = codeOf(answer.status, answer.body);" + NL + "    if (lost && code === 'not_found') {", [T_ORD]),
 ('orders: a cancel is tried once', ORD,
  "export const MARGIN_WRITE_ATTEMPTS = 3;",
  "export const MARGIN_WRITE_ATTEMPTS = 1;", [T_ORD]),
 ('orders: the reads are signed with the trading key', ORD,
  "(o.synthetic ? 'synthetic' : (safeKey(o.readKey) ?? 'no-read-key'));",
  "(o.synthetic ? 'synthetic' : (safeKey(o.tradingKey) ?? 'no-read-key'));", [T_ORD]),
 ('orders: a read of another order is taken', ORD,
  "      if (order === null || order.orderId !== orderId) {",
  "      if (order === null) {", [T_ORD]),
 ("orders: an order page's unreadable order is dropped without a count", ORD,
  "        if (order === null) skipped += 1;",
  "        if (order === null) skipped += 0;", [T_ORD]),
 ('orders: a refusal whose body failed mid-read is read as refused', ORD,
  "    if (wire.body === undefined) {" + NL + "      log(call, `answer ${wire.status} could not be read; outcome unknown`);",
  "    if (false) {" + NL + "      log(call, `answer ${wire.status} could not be read; outcome unknown`);", [T_ORD]),
 ("orders: a create's order_already_exists is read as refused, though the order may be this one", ORD,
  "      if (call === 'create' && code === 'order_already_exists') {",
  "      if (false) {", [T_ORD]),
 ('orders: a 201 about another client order ID is read as placed', ORD,
  "(answeredId !== undefined && answeredId !== null && answeredId !== '' && answeredId !== sentId) || ",
  "", [T_ORD]),
 ('orders: a 201 counting more than was sent is read as placed', ORD,
  " || filled + remaining > sentCount) {",
  ") {", [T_ORD]),
 ('orders: an order list time in milliseconds is sent', ORD,
  " || v > MAX_QUERY_SECONDS) return",
  ") return", [T_ORD]),
 ("orders: a decrease forgets a lost attempt", ORD,
  "      return endOfRetried('decrease', answer, lost, local);",
  "      return endOfRetried('decrease', answer, false, local);", [T_ORD]),
 ("orders: Kalshi's upper-case codes are not read", ORD,
  "PLAIN_WORD.test(code) ? code.toLowerCase() : undefined;",
  "PLAIN_WORD.test(code) ? code : undefined;", [T_ORD]),
]

GROUPS = {
    'account': 'the margin account reads fail closed, include isolated positions, and need a read key',
    'check': "the account check speaks only for the key held now",
    'feed': 'the margin feed signs for its path, reads with its own readers, and reads a fill exactly',
    'core': 'the core gives the margin feed each read key, stops it, and never builds it in a simulated run',
    'orders': 'the perps order client never resends a create, tells refused from unknown, and sends only what it should',
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
