"""Mutation checks for the app's perps subaccount, step 5f-1, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers the app's perps subaccount and its cash moves (decision 50, the owner's 118a and 121a):
- packages/core/src/perps/subaccount-transfer.ts (tests: packages/core/src/perps/subaccount-transfer.test.ts): the only perps cash move;
- packages/core/src/perps/reads.ts (tests: packages/core/src/perps/reads.test.ts): the reads' subaccount rules;
- packages/core/src/kalshi/margin-account.ts (tests: packages/core/src/kalshi/margin-account.test.ts): `subaccountQuery` and its use;
- packages/core/src/trading-keys.ts (tests: packages/core/src/trading-keys.test.ts): `perpsAccount` and `perpsTransferAllowed`;
- packages/core/src/core-control.ts (tests: packages/core/src/core-control-perps.test.ts): the wiring of the reads, the move and the view;
- packages/core/src/data-channel.ts (tests: packages/core/src/data-channel-perps-ticket.test.ts): the move's and the view read's routes;
- packages/kalshi-keys/src/perps-subaccount.ts (tests: packages/kalshi-keys/src/perps-subaccount.test.ts): making the subaccount on Kalshi;
- packages/kalshi-keys/src/key-store.ts (tests: packages/kalshi-keys/src/key-store.test.ts): its number in `perps.json`, recorded once and kept (125a);
- apps/desktop/src/key-service.ts (tests: apps/desktop/src/key-service.test.ts): the action that makes it, and the number to the core;
- packages/ui/src/account-tab/perps-subaccount-model.ts (tests: its .test.ts): the amount typed and the cap's room.
The reads' other rules are mutate-perps-reads.py's (its `funds` entries: another subaccount's balance, a missing one never zero). What the
entries aim at, one per rule whose failure would cost the most:
- the move's local refusals, nothing sent: synthetic or another environment, a bad direction or amount, no subaccount (1 to 63), no money key
  or transfers not allowed exactly true, and the key asked again right before signing;
- the cap: a move in only, read fresh, the subaccount's account equity plus the amount at or under $100; an unlisted subaccount counts as 0,
  one listed twice is unreadable;
- the send: `in` from 0 to the subaccount, `out` the reverse, the amount in cents, a new ID per move, never resent, one move at a time;
- the answers: moved only for a 200 whose body is a JSON object; a 403 permission_denied is settlement-or-funding; an unreadable refusal,
  a 409 or an unknown-outcome code is unknown;
- the reads: no subaccount rejects (1 to 63); positions, resting, fills and funding each send it; another subaccount's position or payment
  rejects (a payment naming none is taken); settled funds are that subaccount's account equity, and a subaccount listed twice rejects;
- `subaccountQuery`: none when not given, 0 to 63 else a rejection; fills on every page and the funding history carry it;
- the keys: `perpsAccount` 1 to 63; `perpsTransferAllowed` needs canMove, and not the event side's account to be the primary;
- the core: the keys message's `perpsSubaccount` passed on; the reads' and the move's `subaccount`, `transferAllowed` and money key; the
  view's balances (0 for an unlisted subaccount, null for an unlisted primary, a subaccount listed twice rejects) and the cap; both getters
  closed from the shutdown on;
- the channel: the move in the order pool and the read out of it; never dropped for a cancel; unavailable with no move; a throw is unknown;
  the direction passed; a failed view read is read-failed;
- making it: the one-off key needs `write`; the POST is sent once; a number of 1 to 63; `mayHaveBeenMade` after a lost or unreadable
  answer, or a 400 with no plain-word code; `onMade` given the number before the delete, and a failing one keeps the key and says made
  but not saved; `setupKeyLeft` on every failure; the one-off key kept after a refusal and unless asked;
- the store (125a): the number in `perps.json`, refused a second time or when bad, checked when read; `perps.json` never removed or rewritten
  by a rotation or a removal; an old number in `keys.json` moved into it, never dropped, never over it, and moved before `keys.json` goes;
- the action: refused before any dialog when one is recorded, when `perps.json` can't be read, or with no read key; Cancel sends nothing;
  the number saved through `onMade` and handed to the core; a failing save rethrown, so told as a failure; the one-off key's being left
  said; a `perps.json` that can't be read gives the core none; a removal reads the number again;
- the form: the amount parsed exactly by its digits, at most 2 decimals, at most $100; a move in's room is the cap less the balance, at or
  under, and needs a balance read; a move out has no cap.

Not entries, on purpose: the fixed phrases' and lines' wording (logging, the confirm box's text, the result texts); the move's 401 and 429
reasons and Kalshi's code (a refusal told with another word is still refused); `outcomeUnknown`'s 408 (408 is not a refusal status, so
dropping it is equivalent); `perpsTransferAllowed`'s `tradingOrdersAllowed` and `tradingKey !== undefined` (canMove is only ever set with
both: equivalent); `perpsSideOpen` and `startTransfer`'s `shuttingDown` (a second guard behind the getters'); the clock, signer and ID
checks that end `not-sent` (an unusable value fails at signing either way); the address checks (shared with every sender, and their own
mutants); the amount's whole-part length check (a longer whole part is over $100 either way: equivalent); the component and the client
(PerpsSubaccountSection.tsx, perps-subaccount-client.ts, perps-subaccount-controller.ts: views and the channel client, with their own tests
and Playwright); the protocol validator's transfer message (its own script's).
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL, sub

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
TR = 'packages/core/src/perps/subaccount-transfer.ts'
TRT = 'packages/core/src/perps/subaccount-transfer.test.ts'
R = 'packages/core/src/perps/reads.ts'
RT = 'packages/core/src/perps/reads.test.ts'
MA = 'packages/core/src/kalshi/margin-account.ts'
MAT = 'packages/core/src/kalshi/margin-account.test.ts'
TK = 'packages/core/src/trading-keys.ts'
TKT = 'packages/core/src/trading-keys.test.ts'
C = 'packages/core/src/core-control.ts'
CT = 'packages/core/src/core-control-perps.test.ts'
DC = 'packages/core/src/data-channel.ts'
DCT = 'packages/core/src/data-channel-perps-ticket.test.ts'
KP = 'packages/kalshi-keys/src/perps-subaccount.ts'
KPT = 'packages/kalshi-keys/src/perps-subaccount.test.ts'
KS = 'packages/kalshi-keys/src/key-store.ts'
KST = 'packages/kalshi-keys/src/key-store.test.ts'
KV = 'apps/desktop/src/key-service.ts'
KVT = 'apps/desktop/src/key-service.test.ts'
U = 'packages/ui/src/account-tab/perps-subaccount-model.ts'
UT = 'packages/ui/src/account-tab/perps-subaccount-model.test.ts'

# the move's checks before queueing, and its answers
REQUEST = "      if ((direction !== 'in' && direction !== 'out') || typeof amountCents !== 'number' || !Number.isSafeInteger(amountCents) || amountCents < 1 || amountCents > MAX_MOVE_CENTS) {"
CAP = "      if (before + amountMicro > MAX_SUBACCOUNT_MICRO) return refused('over-cap');"
KEY_AGAIN = "    const key = keyNow();" + NL + "    if (key === undefined) return refused('no-money-key');"
REASON = "status === 403 && code === 'permission_denied' ? 'permission-denied'"
POOL = "msg.type.startsWith('ticket-') && msg.type !== 'ticket-perps-position' ? 'order'"
SUB_CHECK = "if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 63) fail('no subaccount');"
QUERY_CHECK = "  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 63) throw new Error('margin account: a subaccount is 0 to 63');"
ALLOWED = "    perpsTransferAllowed: () => tradingCanMove && tradingOrdersAllowed && tradingKey !== undefined,"
VIEW_BALANCE = "    balance: subaccount === undefined ? null : (equityOf(subaccount) ?? 0),"
LOST = "    fail(SUBACCOUNT_OUTCOME_UNKNOWN, { mayHaveBeenMade: true });"
UNREADABLE_NUMBER = "  if (!isSubaccount(n)) return fail(SUBACCOUNT_NUMBER_UNREADABLE, { mayHaveBeenMade: true });"
UNCLEAR_400 = "      if (err.status === 400 && code === undefined) fail(SUBACCOUNT_REFUSED_UNCLEAR, { mayHaveBeenMade: true });"
NOT_SAVED = "    fail(SUBACCOUNT_NOT_SAVED, { mayHaveBeenMade: true, madeButNotSaved: true });"
REMOVE_KEY = "removeSetupKey(http, { signer: full, keyId }, { signer: reader, keyId: readKeyId })"
SAVE_WRITE = "    if (legacy.move) files.push(legacy.move);" + NL + "    try {" + NL + "      await this.files.writeAll(files);"
LEGACY_PLAN = "(await this.files.read(FILE.perps)) === null ? { move: perpsFile(n), keep: false } : { keep: true }"
REMOVE_MOVE = "      if (legacy.move) await this.files.writeAll([legacy.move]);"
READ_NUMBER_FAIL = "      this.note(`the perps subaccount number could not be read (${err instanceof KeyStoreError ? err.kind : 'error'}); the core gets none`);" + NL + "      return null;"
CENTS = "  const cents = Number(whole === '' ? '0' : whole) * 100 + Number(frac.padEnd(2, '0'));"

M = [
 # ======== the cash move (subaccount-transfer.ts)
 # ---- refused locally, nothing sent
 ('local: a synthetic run sends', TR, "      if (!live) return Promise.resolve(refused('synthetic'));" + NL, "", [TRT]),
 ('local: a bad direction goes on', TR, REQUEST, REQUEST.replace("(direction !== 'in' && direction !== 'out') || ", ''), [TRT]),
 ('local: an amount of 0 goes on', TR, REQUEST, REQUEST.replace('amountCents < 1', 'amountCents < 0'), [TRT]),
 ('local: an amount over $100 goes on', TR, REQUEST, REQUEST.replace('amountCents > MAX_MOVE_CENTS', 'amountCents > MAX_MOVE_CENTS + 1'), [TRT]),
 ('local: no subaccount goes on', TR, "      if (!isAppSubaccount(subaccount)) return Promise.resolve(refused('no-subaccount'));" + NL, "", [TRT]),
 ('local: subaccount 0, the primary, is taken', TR, "v >= MIN_APP_SUBACCOUNT && v <= MAX_APP_SUBACCOUNT;", "v >= 0 && v <= MAX_APP_SUBACCOUNT;", [TRT]),
 ('local: subaccount 64 is taken', TR, "v >= MIN_APP_SUBACCOUNT && v <= MAX_APP_SUBACCOUNT;", "v >= MIN_APP_SUBACCOUNT && v <= MAX_APP_SUBACCOUNT + 1;", [TRT]),
 ('local: transfers not allowed still move', TR, "      if ((o.transferAllowed() as unknown) !== true) return undefined;" + NL, "", [TRT]),
 ('local: the key is not asked again before signing', TR, KEY_AGAIN, "    const key = o.moneyKey() as TradingKey;", [TRT]),
 # ---- the cap
 ('cap: exactly $100 after the move is refused', TR, CAP, CAP.replace(' > MAX_SUBACCOUNT_MICRO', ' >= MAX_SUBACCOUNT_MICRO'), [TRT]),
 ('cap: a move in over $100 goes', TR, CAP + NL, "", [TRT]),
 ('cap: the cap is checked on a move out, not in', TR, "    if (direction === 'in') {" + NL + "      const read = await balanceOf(subaccount);", "    if (direction === 'out') {" + NL + "      const read = await balanceOf(subaccount);", [TRT]),
 ('cap: an unlisted subaccount is unreadable before any move in', TR, "    if (mine.length === 0) return movedIn ? null : { equity: 0, position: false };", "    if (mine.length === 0) return null;", [TRT]),
 ('cap: an unlisted subaccount counts as empty after a move in', TR, "    if (mine.length === 0) return movedIn ? null : { equity: 0, position: false };", "    if (mine.length === 0) return { equity: 0, position: false };", [TRT]),
 ('cap: a subaccount listed twice is read', TR, "    if (mine.length !== 1) return null;" + NL, "", [TRT]),
 ("cap: the primary's balance is read", TR, "isRecord(s) && s.subaccount === subaccount);", "isRecord(s) && s.subaccount === 0);", [TRT]),
 ("cap: the balance is the position value", TR, "    const equity = entry.accountEquity;", "    const equity = entry.positionValue;", [TRT]),
 # ---- the review's fixes: a position open, a negative equity, the floor against a lagging read
 ('position: a move in goes with a position open', TR, "      if (read.position) return refused('position-open');" + NL, "", [TRT]),
 ('position: a position is only its value', TR, "    const position = entry.positionValue !== 0 || entry.initialMargin !== 0 || entry.maintenanceMargin !== 0;", "    const position = entry.positionValue !== 0;", [TRT]),
 ('position: a negative equity is taken', TR, "      if (read.equity < 0) return refused('balance-unreadable');" + NL, "", [TRT]),
 ('floor: the cap reads the balance alone, not the floor', TR, "      before = Math.max(read.equity, floor);", "      before = read.equity;", [TRT]),
 ('floor: an unknown move in leaves the floor', TR, "    if (direction === 'in' && (result.kind === 'moved' || result.kind === 'unknown')) {", "    if (direction === 'in' && result.kind === 'moved') {", [TRT]),
 ('floor: a move in never raises the floor', TR, "      floor = before + amountMicro;" + NL, "", [TRT]),
 ('floor: a move in never marks the unlisted rule', TR, "      movedIn = true;" + NL, "", [TRT]),
 ('floor: a move out never lowers the floor', TR, "      floor = Math.max(0, floor - amountMicro);", "      void amountMicro;", [TRT]),
 ('floor: an unknown move out lowers the floor', TR, "    } else if (direction === 'out' && result.kind === 'moved') {", "    } else if (direction === 'out' && result.kind !== 'refused') {", [TRT]),
 # ---- the send
 ("send: a move in comes from the subaccount", TR, "      from_subaccount: direction === 'in' ? 0 : subaccount,", "      from_subaccount: direction === 'in' ? subaccount : 0,", [TRT]),
 ("send: a move in goes to the primary", TR, "      to_subaccount: direction === 'in' ? subaccount : 0,", "      to_subaccount: direction === 'in' ? 0 : subaccount,", [TRT]),
 ('send: the amount is sent in dollars', TR, "      amount_cents: amountCents,", "      amount_cents: amountCents / 100,", [TRT]),
 ('send: one ID for every move', TR, "  const newTransferId = o.newTransferId ?? randomUUID;", "  const firstId = (o.newTransferId ?? randomUUID)();" + NL + "  const newTransferId = () => firstId;", [TRT]),
 ('send: a move with no answer is sent again', TR, "    if (wire.kind === 'no-answer') return unknown('no answer');", "    if (wire.kind === 'no-answer') {" + NL + "      await send(key, { client_transfer_id: id });" + NL + "      return unknown('no answer');" + NL + "    }", [TRT]),
 ('send: moves run side by side', TR, "      tail = result;" + NL, "", [TRT]),
 # ---- the answers
 ('answer: an unreadable 200 is moved', TR, "      if (isRecord(parseJson(body))) {", "      if (body !== undefined) {", [TRT]),
 ('answer: another 2xx is moved', TR, "    if (status === 200) {", "    if (status >= 200 && status < 300) {", [TRT]),
 ('answer: a permission refusal is told as its code', TR, REASON, REASON.replace("? 'permission-denied'", "? 'permission_denied'"), [TRT]),
 ('answer: a 409 is refused', TR, "new Set([400, 401, 403, 404, 429]);", "new Set([400, 401, 403, 404, 409, 429]);", [TRT]),
 ('answer: an unknown-outcome code is refused', TR, "  return code !== undefined && UNKNOWN_OUTCOME_CODES.has(code);", "  return false;", [TRT]),
 ('answer: a refusal with an unreadable body is refused', TR, "    if (status >= 400 && status < 500 && body === undefined) return unknown('a refusal whose body could not be read');" + NL, "", [TRT]),

 # ======== the reads (reads.ts)
 ('reads: subaccount 0, the primary, is read', R, SUB_CHECK, SUB_CHECK.replace('n < 1', 'n < 0'), [RT]),
 ('reads: subaccount 64 is read', R, SUB_CHECK, SUB_CHECK.replace('n > 63', 'n > 64'), [RT]),
 ('reads: the positions read every subaccount', R, "o.account.positions(auth, { subaccount }, opts())", "o.account.positions(auth, {}, opts())", [RT]),
 ('reads: the resting orders read every subaccount', R, "limit: PAGE_LIMIT, subaccount, ...(cursor", "limit: PAGE_LIMIT, ...(cursor", [RT]),
 ("reads: the day's fills read every subaccount", R, "o.account.fillsSince(auth, minTs, { subaccount }, opts())", "o.account.fillsSince(auth, minTs, {}, opts())", [RT]),
 ("reads: the day's funding reads every subaccount", R, "o.account.fundingPayments(auth, { ...dates, subaccount }, opts())", "o.account.fundingPayments(auth, { ...dates }, opts())", [RT]),
 ("reads: another subaccount's position is taken", R, "      if (!got.every((p) => p.subaccount === subaccount)) fail(\"the positions read gave another subaccount's\");" + NL, "", [RT]),
 ("reads: another subaccount's funding payment is taken", R, "f.subaccount === null || f.subaccount === subaccount)", "f.subaccount === null || f.subaccount !== undefined)", [RT]),
 ('reads: a funding payment naming no subaccount rejects', R, "f.subaccount === null || f.subaccount === subaccount)", "f.subaccount === subaccount)", [RT]),
 ('reads: the settled funds are the account-wide figure', R, "      const funds: unknown = mine[0]!.accountEquity;", "      const funds: unknown = balance.settledFunds;", [RT]),
 ('reads: a subaccount listed twice in the balance is read', R, "      if (mine.length > 1) fail('the balance gave the subaccount twice');" + NL, "", [RT]),

 # ======== the account reads' subaccount query (margin-account.ts)
 ('query: none given sends the primary', MA, "  if (v === undefined) return {};", "  if (v === undefined) return { subaccount: 0 };", [MAT]),
 ('query: a negative subaccount is sent', MA, QUERY_CHECK, QUERY_CHECK.replace('v < 0', 'v < -1'), [MAT]),
 ('query: subaccount 64 is sent', MA, QUERY_CHECK, QUERY_CHECK.replace('v > 63', 'v > 64'), [MAT]),
 ("query: the fills' pages read every subaccount", MA, "limit: MAX_FILLS_LIMIT, ...(subaccount === undefined ? {} : { subaccount }) }", "limit: MAX_FILLS_LIMIT }", [MAT]),
 ('query: the funding history reads every subaccount', MA, "end_date: q.endDate, ...subaccountQuery(q.subaccount) };", "end_date: q.endDate };", [MAT]),
 ('query: the positions read every subaccount', MA, "{ ticker: q.ticker, ...subaccountQuery(q.subaccount) }", "{ ticker: q.ticker }", [MAT]),

 # ======== the keys (trading-keys.ts)
 ('keys: a perps subaccount of 0 or 64 is taken', TK, "        nextPerps = isSubaccount(perps) ? perps : undefined;", "        nextPerps = typeof perps === 'number' ? perps : undefined;", [TKT]),
 ('keys: a key that may not move cash moves perps cash', TK, ALLOWED, ALLOWED.replace('tradingCanMove && ', ''), [TKT]),
 ("keys: perps moves need the event side's account to be the primary", TK, ALLOWED, ALLOWED.replace('tradingKey !== undefined,', 'tradingKey !== undefined && tradingAccount === 0,'), [TKT]),

 # ======== the core (core-control.ts)
 ("core: the keys message's perps subaccount is dropped", C, "                perpsSubaccount: msg.perpsSubaccount," + NL, "", [CT]),
 ("core: the reads name no subaccount", C, "          subaccount: () => accountKeys?.perpsAccount()," + NL + "        });" + NL + "        perpsSide = ", "          subaccount: () => undefined," + NL + "        });" + NL + "        perpsSide = ", [CT]),
 ("core: the move names no subaccount", C, "          readBalance," + NL + "          subaccount: () => accountKeys?.perpsAccount(),", "          readBalance," + NL + "          subaccount: () => 1,", [CT]),
 ('core: the move is always allowed', C, "          transferAllowed: () => accountKeys?.perpsTransferAllowed() === true,", "          transferAllowed: () => true,", [CT]),
 ("core: the move's money key is the read key", C, "          moneyKey: () => accountKeys?.trading(),", "          moneyKey: () => accountKeys?.read() as never,", [CT]),
 ("view: an unlisted subaccount's balance is not read", C, VIEW_BALANCE, VIEW_BALANCE.replace('?? 0)', '?? null)'), [CT]),
 ("view: the subaccount's balance is the primary's", C, VIEW_BALANCE, VIEW_BALANCE.replace('(equityOf(subaccount) ?? 0)', '(equityOf(0) ?? 0)'), [CT]),
 ("view: an unlisted primary holds nothing", C, "    primaryBalance: primary ?? null,", "    primaryBalance: primary ?? 0,", [CT]),
 ('view: a subaccount listed twice is read', C, "    if (found.length > 1) throw new Error('a subaccount is listed twice');" + NL, "", [CT]),
 ('view: the cap is not $100', C, "    cap: MAX_SUBACCOUNT_MICRO,", "    cap: 2 * MAX_SUBACCOUNT_MICRO,", [CT]),
 ('shutdown: the move is still given', C, "        return shuttingDown ? undefined : perpsTransfer;", "        return perpsTransfer;", [CT]),
 ('shutdown: the view is still given', C, "        return shuttingDown ? undefined : perpsSubaccountView;", "        return perpsSubaccountView;", [CT]),

 # ======== the channel (data-channel.ts)
 ("route: the move is out of the order pool", DC, POOL, "msg.type.startsWith('ticket-') && msg.type !== 'ticket-perps-position' && msg.type !== 'ticket-perps-transfer' ? 'order'", [DCT]),
 ("route: the view read is in the order pool", DC, POOL, "(msg.type.startsWith('ticket-') || msg.type === 'perps-subaccount-read') && msg.type !== 'ticket-perps-position' ? 'order'", [DCT]),
 ('route: a cancel from the page drops the move\'s answer', DC, None, sub(
     ("      await this.runPerpsTransfer(m);", "      await this.runPerpsTransfer(m, signal);"),
     ("  private async runPerpsTransfer(m: PerpsTransferRequest): Promise<void> {", "  private async runPerpsTransfer(m: PerpsTransferRequest, signal?: AbortSignal): Promise<void> {"),
     ("    this.reply({ type: 'ticket-perps-transfer-result', id: m.id, result });", "    if (signal?.aborted) return;" + NL + "    this.reply({ type: 'ticket-perps-transfer-result', id: m.id, result });"),
 ), [DCT]),
 ('route: no move is answered unknown', DC, "      this.reply({ type: 'ticket-perps-transfer-result', id: m.id, result: { kind: 'refused', reason: PERPS_UNAVAILABLE } });", "      this.reply({ type: 'ticket-perps-transfer-result', id: m.id, result: { kind: 'unknown' } });", [DCT]),
 ('route: a move that throws is refused', DC, "      result = { kind: 'unknown' };" + NL + "    }" + NL + "    this.reply({ type: 'ticket-perps-transfer-result', id: m.id, result });", "      result = { kind: 'refused', reason: 'other' };" + NL + "    }" + NL + "    this.reply({ type: 'ticket-perps-transfer-result', id: m.id, result });", [DCT]),
 ('route: every move is a move in', DC, "      result = await transfer.move(m.direction, m.amountCents);", "      result = await transfer.move('in', m.amountCents);", [DCT]),
 ('route: a failed view read is told as no error', DC, "      view = null;" + NL + "      error = PERPS_READ_FAILED;", "      view = null;", [DCT]),

 # ======== making the subaccount (perps-subaccount.ts)
 ('make: a one-off key without write is used', KP, "if (!self || !self.scopes.includes('read') || !self.scopes.includes('write')) fail(SUBACCOUNT_KEY_TOO_NARROW);", "if (!self || !self.scopes.includes('read')) fail(SUBACCOUNT_KEY_TOO_NARROW);", [KPT]),
 ('make: a lost answer sends the POST again', KP, LOST, "    answer = await signedCall(http, { signer: full, keyId, method: 'POST', path: '/portfolio/margin/subaccounts', body: {} }).catch(() => fail(SUBACCOUNT_OUTCOME_UNKNOWN, { mayHaveBeenMade: true }));", [KPT]),
 ('make: a lost answer says none was made', KP, LOST, LOST.replace('true', 'false'), [KPT]),
 ('make: an unreadable number says none was made', KP, UNREADABLE_NUMBER, UNREADABLE_NUMBER.replace('true', 'false'), [KPT]),
 ('make: a number outside 1 to 63 is taken', KP, UNREADABLE_NUMBER, UNREADABLE_NUMBER.replace('!isSubaccount(n)', "typeof n !== 'number'"), [KPT]),
 ('make: a 400 with no plain-word code says none was made', KP, UNCLEAR_400 + NL, "", [KPT]),
 ("make: a 400 is unclear only with no code at all, plain or not", KP, UNCLEAR_400, UNCLEAR_400.replace('code === undefined', 'err.code === undefined'), [KPT]),
 ('make: a 400 with a plain-word code may have made one', KP, UNCLEAR_400, UNCLEAR_400.replace(' && code === undefined', ''), [KPT]),
 ('make: a refusal deletes the one-off key', KP, "      const code = plainCode(err.code);", "      if (deleteSetupKey) await " + REMOVE_KEY + ";" + NL + "      const code = plainCode(err.code);", [KPT]),
 ('make: the one-off key is deleted unless asked not to', KP, "  const deleteSetupKey = input.deleteSetupKey === true;", "  const deleteSetupKey = input.deleteSetupKey !== false;", [KPT]),
 ('make: a failure says the one-off key is gone', KP, "{ ...flags, setupKeyLeft: true }", "{ ...flags }", [KPT]),
 ('make: the number is not handed to onMade', KP, "    await onMade(n);", "    void onMade;", [KPT]),
 ('make: onMade is called after the delete', KP, None, sub(
     ("    await onMade(n);", "    void 0;"),
     ("  go('done');", "  await onMade(n);" + NL + "  go('done');"),
 ), [KPT]),
 ('make: a failing onMade still deletes the one-off key', KP, NOT_SAVED, "    if (deleteSetupKey) await " + REMOVE_KEY + ";" + NL + NOT_SAVED, [KPT]),
 ('make: a failing onMade is told as made', KP, NOT_SAVED + NL, "", [KPT]),
 ('make: a failing onMade is not told as made but not saved', KP, NOT_SAVED, NOT_SAVED.replace(', madeButNotSaved: true', ''), [KPT]),
 # ---- its number in the store (key-store.ts: perps.json, 125a)
 ('store: a second number replaces the first', KS, "    if (current !== null) throw new KeyStoreError('already-recorded',", "    if (false) throw new KeyStoreError('already-recorded',", [KST]),
 ('store: a bad number is saved', KS, "    if (!isSubaccount(n)) throw new KeyStoreError('not-written', 'the perps subaccount number is not valid", "    if (false) throw new KeyStoreError('not-written', 'the perps subaccount number is not valid", [KST]),
 ('store: a bad stored number is read', KS, "      if (perps !== undefined && !isSubaccount(perps)) throw new Error('perps');" + NL, "", [KST]),
 ('store: a bad perps.json number is read', KS, "parsed.version !== 1 || !isSubaccount(parsed.perpsSubaccount)) throw new Error('shape');", "parsed.version !== 1 || typeof parsed.perpsSubaccount !== 'number') throw new Error('shape');", [KST]),
 ('store: a rotation drops the number', KS, SAVE_WRITE, SAVE_WRITE.replace("    try {", "    await this.files.remove(FILE.perps);" + NL + "    try {"), [KST]),
 ('store: a rotation rewrites perps.json', KS, SAVE_WRITE, SAVE_WRITE.replace("    try {", "    const kept = await this.perpsSubaccount().catch(() => null);" + NL + "    if (kept !== null && !legacy.move) files.push(perpsFile(kept));" + NL + "    try {"), [KST]),
 ('store: a removal of the keys drops the number', KS, "      await this.files.remove(FILE.ids);", "      await this.files.remove(FILE.ids);" + NL + "      await this.files.remove(FILE.perps);", [KST]),
 ('store: a rotation drops an old number perps.json cannot take', KS, "      ...(legacy.keep ? { perpsSubaccount: current.perpsSubaccount } : {}),", "", [KST]),
 ('store: a removal drops an old number perps.json cannot take', KS, "const next: StoredMetadata = { version: 1, ...(legacy.keep ? { perpsSubaccount: current.perpsSubaccount } : {}) };", "const next: StoredMetadata = { version: 1 };", [KST]),
 ('store: an old number is dropped, not moved', KS, "{ move: perpsFile(n), keep: false }", "{ keep: false }", [KST]),
 ('store: an old number overwrites perps.json', KS, LEGACY_PLAN, "{ move: perpsFile(n), keep: false }", [KST]),
 ('store: a removal of both keys drops the old number', KS, REMOVE_MOVE + " ", "", [KST]),
 ('store: a removal deletes keys.json before moving the old number', KS, None, sub(
     (REMOVE_MOVE + " ", "      void 0; "),
     ("      else await this.files.remove(FILE.metadata);", "      else await this.files.remove(FILE.metadata);" + NL + REMOVE_MOVE),
 ), [KST]),
 # ---- the action (key-service.ts)
 ('action: a second subaccount is made', KV, "      if (recorded !== null) return { ok: false, message: PERPS_SUBACCOUNT_MADE };" + NL, "", [KVT]),
 ('action: an unreadable perps.json is taken for none', KV, "        return { ok: false, message: PERPS_RECORD_UNREADABLE };", "        recorded = null;", [KVT]),
 ('action: no read key still asks for the file', KV, "      if (!listed.read) return { ok: false, message: PERPS_NO_READ_KEY };" + NL, "", [KVT]),
 ("action: the confirm's Cancel goes on", KV, "      if (confirmed !== true) return { ok: false, message: PERPS_NOTHING_SENT };" + NL, "", [KVT]),
 ('action: the number is not recorded', KV, "                  await this.d.store.setPerpsSubaccount(n);", "                  void n;", [KVT]),
 ('action: a store failure after Kalshi made it is told done', KV, "                  saveFailure = err instanceof KeyStoreError ? err.kind : 'error';" + NL + "                  throw err;", "                  saveFailure = err instanceof KeyStoreError ? err.kind : 'error';", [KVT]),
 ('action: a failure does not say the one-off key is left', KV, "err.setupKeyLeft ? withSetupKeyLeft(err.phrase) : err.phrase", "err.phrase", [KVT]),
 ('action: the core is not given the number', KV, "      ...(this.perpsSubaccount === null ? {} : { perpsSubaccount: this.perpsSubaccount })," + NL, "", [KVT]),
 ('action: an unreadable perps.json hands on the last number', KV, READ_NUMBER_FAIL, READ_NUMBER_FAIL.replace("      return null;", "      return this.perpsNumber;"), [KVT]),
 ('action: a removal drops the number from the status', KV, "      this.perpsNumber = await this.readPerpsNumber();", "      this.perpsNumber = null;", [KVT]),

 # ======== the form (perps-subaccount-model.ts)
 ('amount: the cents are read as a number, not by the digits', U, CENTS, "  const cents = Math.floor(Number(t) * 100);", [UT]),
 ('amount: one decimal is read as cents', U, CENTS, CENTS.replace("Number(frac.padEnd(2, '0'))", 'Number(frac)'), [UT]),
 ('amount: three decimals are taken', U, "  if (frac.length > 2) return", "  if (frac.length > 3) return", [UT]),
 ('amount: exactly $100 is refused', U, "  if (cents > PERPS_TRANSFER_MAX_CENTS) return", "  if (cents >= PERPS_TRANSFER_MAX_CENTS) return", [UT]),
 ("room: a move in up to the cap's room is refused", U, "  if (parsed.cents * UNITS_PER_CENT > room) {", "  if (parsed.cents * UNITS_PER_CENT >= room) {", [UT]),
 ("room: the subaccount's balance is not taken off the cap", U, "  const room = view.cap - view.balance;", "  const room = view.cap;", [UT]),
 ('room: the cap holds a move out, not in', U, "  if (!parsed.ok || direction === 'out') return parsed;", "  if (!parsed.ok || direction === 'in') return parsed;", [UT]),
 ("room: a balance not read leaves the cap's room", U, "  if (view === null || view.balance === null) return", "  if (view === null) return", [UT]),
]

GROUPS = {
    'position': 'no move in while the subaccount holds a position, or reads a negative equity (the review)',
    'floor': 'a lagging read cannot let moves in pass the cap: the floor of what this process can vouch for (the review)',
    'local': 'a move refused locally, nothing sent: synthetic, a bad direction or amount, no subaccount (1 to 63), no money key, asked again before signing',
    'cap': "a move in only, read fresh: the subaccount's account equity plus the amount at or under $100; unlisted counts as 0, twice is unreadable",
    'send': 'in is from 0 to the subaccount, out the reverse, in cents, a new ID per move, never resent, one at a time',
    'answer': 'moved only for a 200 JSON object; settlement-or-funding; an unreadable refusal, a 409 or an unknown-outcome code is unknown',
    'reads': "the reads: no subaccount rejects; each read sends it; another subaccount's position or payment rejects; its account equity",
    'query': "subaccountQuery: none when not given, 0 to 63 else a rejection; every page of fills, the funding history and the positions carry it",
    'keys': 'perpsAccount 1 to 63; perpsTransferAllowed needs canMove, not the primary as the event account',
    'core': "the core's wiring: the keys' perps subaccount, the reads' and the move's subaccount, transferAllowed and money key",
    'view': "readPerpsSubaccountView: each balance, 0 for an unlisted subaccount, null for an unlisted primary, twice rejects, the cap",
    'shutdown': 'the move and the view are given to the channel only until the shutdown',
    'route': 'the move in the order pool and never dropped for a cancel, the read out of it; unavailable, a throw is unknown, the direction, read-failed',
    'make': 'making it: write scope, one POST, a number 1 to 63, mayHaveBeenMade (an unclear 400 too), onMade before the delete, setupKeyLeft',
    'store': "perps.json: recorded once, checked, untouched by a rotation or a removal; an old keys.json number moved, never dropped",
    'action': 'refused before any dialog (recorded, unreadable, no read key); Cancel; saved through onMade; a failed save told; fail closed',
    'amount': 'the amount typed: exact by its digits, at most 2 decimals, at most $100',
    'room': "a move in's room: the cap less the balance, at or under, a balance read; a move out has no cap",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
