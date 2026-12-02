"""Mutation checks for the small perps ticket, part 5e-3, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers the small perps ticket (decision 46, the owner's 99a and 100a: takes only until step 6; decision 48: one check at the process boundary):
- packages/core/src/data-channel.ts (tests: packages/core/src/data-channel-perps-ticket.test.ts): `runPerpsTicket`, `refusePerps`,
  `perpsTakeResultOf`, `perpsCloseResultOf` and `perpsAlert`;
- packages/core/src/perps/side.ts (tests: packages/core/src/perps/side.test.ts): `positionsIn`;
- packages/core/src/core-control.ts (tests: packages/core/src/core-control-perps.test.ts): `perpsSideOpen()` and the side's alert to the page;
- packages/protocol/src/validate.ts (tests: packages/protocol/src/validate.test.ts): the perps intent's checks and the Close's and position read's ticker;
- packages/ui/src/perp/perps-ticket-model.ts (tests: packages/ui/src/perp/perps-ticket-model.test.ts): `exactUnits` and `toPerpsIntent`.
The perps side's own links are mutate-perps-side.py's, and the core's wiring of it mutate-core-perps.py's. What the entries aim at, one per rule
whose failure would cost the most:
- the intent's mapping to the side: a take (`take: true`), its stop-loss as a bracket with no take-profit, the side, the count and the price;
- refused before the side: a ticker outside PERPS_MARKETS (`not-a-perps-market`), no side (`unavailable`), a refused position read told no position;
- each result's mapping (a refused, a not-placed or an unknown take never told placed or refused the wrong way; what filled and rests; no
  order key or ID); a Close's (a refused or stopped Close never told closed), on the ticker asked;
- a take or a Close that throws answers `unknown`, never refused;
- the position read: the market asked, each position's sign and subaccount type only; a failed read is `read-failed`, never no position;
- the perps requests go to the perps side and count toward the ticket's order pool;
- the alert push goes through `reply` (nothing once closed) and never throws; the core sends the side's alert to the channel, guarded;
- the side's `positionsIn` keeps only that market, and answers `[]` with no read once stopped; the channel gets no side once it is stopped;
- the validator: exactly the five fields, the ticker, a side of bid or ask, positive safe integers, the stop carried as sent;
- the form: exact decimal text to integer units (the scale, the fraction's leading zeros, a minus sign of either kind, too many decimals,
  too large, zero, trailing text), long to bid and short to ask, the stop's side of the price, and each field's units.

Not entries, on purpose: the fixed words' and lines' wording; the inner catches for a logger that throws (`perpsFailure`, `perpsAlert`);
`perpsSideOpen`'s `shuttingDown` (the shutdown stops the side synchronously first, so it is a second guard and its removal an equivalent
change); a cancel never dropping a perps answer (the rule is the absence of a signal check, so there is no passage to change); the take's
ticker in the intent (the ticker checked is the intent's own, so a change to either is equivalent); the validator's `keys.every` (an extra
standing in for a missing field is refused by that field's own check: equivalent) and its key count (likewise, with another reason only);
the form's `ticker` refusal (the core refuses a ticker outside PERPS_MARKETS), its trailing zeros (dropping them only refuses), its final
`ok` checks (each failure has already added a problem: equivalent), the result and position wording and the buttons' enabling (what the
owner sees; the core decides); PerpsTicket.tsx and perps-ticket-client.ts (a view and the channel client, with their own tests and Playwright).
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL, sub

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
DC = 'packages/core/src/data-channel.ts'
DCT = 'packages/core/src/data-channel-perps-ticket.test.ts'
S = 'packages/core/src/perps/side.ts'
ST = 'packages/core/src/perps/side.test.ts'
C = 'packages/core/src/core-control.ts'
CT = 'packages/core/src/core-control-perps.test.ts'
V = 'packages/protocol/src/validate.ts'
VT = 'packages/protocol/src/validate.test.ts'
U = 'packages/ui/src/perp/perps-ticket-model.ts'
UT = 'packages/ui/src/perp/perps-ticket-model.test.ts'

# the data channel's call to the side, and its parts
PLACE = "result = perpsTakeResultOf(await side.place({ ticker: i.ticker, side: i.side, count: i.count, price: i.price, take: true, stop: { kind: 'bracket', stopLossPrice: i.stopLossPrice, takeProfitPrice: null } }));"


def place(old, new):
    """A change to the take's intent as the channel hands it to the side."""
    return PLACE.replace(old, new, 1)


TAKE_TO_REFUSED = "  if (r.kind === 'refused') return { kind: 'refused', reason: r.reason };" + NL + "  if (r.kind === 'placed')"
TAKE_PLACED = "  if (r.kind === 'placed') return { kind: 'placed', filled: r.filled, resting: r.resting };"
TAKE_NOT_PLACED = "  if (r.kind === 'not-placed') return { kind: 'not-placed', code: r.code };"
TAKE_LAST = TAKE_NOT_PLACED + NL + "  return { kind: 'unknown' };"
CLOSE_CLOSED = "  if (r.kind === 'closed') return { kind: 'closed' };"
CLOSE_REFUSED = "  if (r.kind === 'refused') return { kind: 'refused', reason: r.reason };"
CLOSE_LAST = CLOSE_REFUSED + NL + "  return { kind: 'stopped' };"
TAKE_THROWN = "        result = { kind: 'unknown' };" + NL + "      }" + NL + "      this.reply({ type: 'ticket-perps-take-result', id: m.id, result });"
CLOSE_THROWN = "        result = { kind: 'unknown' };" + NL + "      }" + NL + "      this.reply({ type: 'ticket-perps-close-result', id: m.id, result });"
READ = "      positions = (await side.positionsIn(ticker)).map((p) => ({ position: p.position, subaccountType: p.subaccountType }));"
PUSH = "      this.reply({ type: 'perps-alert', what });"

NUM = {f: f"  if (!isInt({f}, 1, Number.MAX_SAFE_INTEGER)) return `${{who}}: bad intent {f}`;" for f in ('count', 'price', 'stopLossPrice')}
ANY_NUM = {f: f"  if (!isInt({f}, 0, Number.MAX_SAFE_INTEGER)) return `${{who}}: bad intent {f}`;" for f in NUM}
BIG_NUM = {f: f"  if (!isInt({f}, 1, Infinity)) return `${{who}}: bad intent {f}`;" for f in NUM}

M = [
 # ======== the data channel (data-channel.ts)
 # ---- the intent's mapping to the side
 ('intent: a resting entry is asked, not a take', DC, PLACE, place('take: true', 'take: false'), [DCT]),
 ('intent: the stop-loss is left off', DC, PLACE, place(", stop: { kind: 'bracket', stopLossPrice: i.stopLossPrice, takeProfitPrice: null }", ''), [DCT]),
 ('intent: the stop-loss goes at the entry price', DC, PLACE, place('stopLossPrice: i.stopLossPrice', 'stopLossPrice: i.price'), [DCT]),
 ('intent: a take-profit is set at the entry price', DC, PLACE, place('takeProfitPrice: null', 'takeProfitPrice: i.price'), [DCT]),
 ('intent: every take is a long', DC, PLACE, place('side: i.side', "side: 'bid'"), [DCT]),
 ('intent: the count goes in whole contracts', DC, PLACE, place('count: i.count', 'count: i.count * 100'), [DCT]),
 ('intent: the entry goes at the stop-loss price', DC, PLACE, place('price: i.price', 'price: i.stopLossPrice'), [DCT]),
 # ---- refused before the side
 ('market: a ticker outside the perps markets reaches the side', DC, "    if (!PERPS_MARKETS.includes(ticker)) {", "    if (false) {", [DCT]),
 ('none: no side is not refused unavailable', DC, "    if (!side) {" + NL + "      this.refusePerps(m, PERPS_UNAVAILABLE);", "    if (false) {" + NL + "      this.refusePerps(m, PERPS_UNAVAILABLE);", [DCT]),
 ('refuse: a refused position read is told no position', DC, "    else this.reply({ type: 'ticket-perps-position-result', id: m.id, positions: null, error: word });", "    else this.reply({ type: 'ticket-perps-position-result', id: m.id, positions: [], error: null });", [DCT]),
 # ---- a take's result
 ('take: a refused take is told placed', DC, TAKE_TO_REFUSED, "  if (r.kind === 'refused') return { kind: 'placed', filled: 0, resting: 0 };" + NL + "  if (r.kind === 'placed')", [DCT]),
 ('take: what filled and what rests are swapped', DC, TAKE_PLACED, "  if (r.kind === 'placed') return { kind: 'placed', filled: r.resting, resting: r.filled };", [DCT]),
 ("take: a placed take's order key and ID reach the page", DC, TAKE_PLACED, "  if (r.kind === 'placed') return { ...r };", [DCT]),
 ("take: Kalshi's no is told placed", DC, TAKE_NOT_PLACED, "  if (r.kind === 'not-placed') return { kind: 'placed', filled: 0, resting: 0 };", [DCT]),
 ('take: an unknown take is told refused', DC, TAKE_LAST, TAKE_NOT_PLACED + NL + "  return { kind: 'refused', reason: 'unknown' };", [DCT]),
 # ---- a Close's result, and its ticker
 ('close: a closed Close is told stopped', DC, CLOSE_CLOSED, "  if (r.kind === 'closed') return { kind: 'stopped' };", [DCT]),
 ('close: a refused Close is told closed', DC, CLOSE_CLOSED + NL + CLOSE_REFUSED, CLOSE_CLOSED + NL + "  if (r.kind === 'refused') return { kind: 'closed' };", [DCT]),
 ('close: a stopped Close is told closed', DC, CLOSE_LAST, CLOSE_REFUSED + NL + "  return { kind: 'closed' };", [DCT]),
 ('close: another market is closed than the one asked', DC, "        result = perpsCloseResultOf(await side.close(ticker));", "        result = perpsCloseResultOf(await side.close('KXBTCPERP'));", [DCT]),
 # ---- a throw answers unknown
 ('unknown: a take that threw is told refused', DC, TAKE_THROWN, TAKE_THROWN.replace("result = { kind: 'unknown' };", "result = { kind: 'refused', reason: 'failed' };"), [DCT]),
 ('unknown: a Close that threw is told refused', DC, CLOSE_THROWN, CLOSE_THROWN.replace("result = { kind: 'unknown' };", "result = { kind: 'refused', reason: 'failed' };"), [DCT]),
 # ---- the position read
 ('position: another market is read than the one asked', DC, READ, READ.replace('side.positionsIn(ticker)', "side.positionsIn('KXBTCPERP')"), [DCT]),
 ('position: a short is told long', DC, READ, READ.replace('position: p.position,', 'position: Math.abs(p.position),'), [DCT]),
 ('position: every position is told isolated', DC, READ, READ.replace('subaccountType: p.subaccountType', "subaccountType: 'isolated'"), [DCT]),
 ("position: the whole position record (subaccount, P&L, margin) reaches the page", DC, READ, "      positions = await side.positionsIn(ticker);", [DCT]),
 ('position: a failed read is told no position', DC, "      positions = null;" + NL + "      error = PERPS_READ_FAILED;", "      positions = [];" + NL + "      error = null;", [DCT]),
 # ---- on the channel
 ('route: the perps requests go to the event ticket service', DC, "    if (m.type === 'ticket-perps-take' || m.type === 'ticket-perps-close' || m.type === 'ticket-perps-position') {", "    if (false) {", [DCT]),
 ("pool: the perps take and Close are outside the ticket's order pool", DC, "    const pool = msg.type === 'ticket-preview' ? 'preview' : msg.type.startsWith('ticket-') && msg.type !== 'ticket-perps-position' ? 'order' : undefined;", "    const pool = msg.type === 'ticket-preview' ? 'preview' : msg.type.startsWith('ticket-') && !msg.type.startsWith('ticket-perps-') ? 'order' : undefined;", [DCT]),
 ("pool: the positions read joins the order pool", DC, "    const pool = msg.type === 'ticket-preview' ? 'preview' : msg.type.startsWith('ticket-') && msg.type !== 'ticket-perps-position' ? 'order' : undefined;", "    const pool = msg.type === 'ticket-preview' ? 'preview' : msg.type.startsWith('ticket-') ? 'order' : undefined;", [DCT]),
 ('pool: a second positions read while one runs is read too', DC, "    if (msg.type === 'ticket-perps-position' && this.positionRead !== undefined) {", "    if (false) {", [DCT]),
 ('pool: a positions read is never freed when it ends', DC, "if (this.positionRead === controller) this.positionRead = undefined;", "void controller;", [DCT]),
 ('pool: a positions read is never marked in flight', DC, "    if (msg.type === 'ticket-perps-position') this.positionRead = controller;", "    void controller;", [DCT]),
 # ---- the alert push
 ('push: an alert never reaches the page', DC, PUSH, "      void what;", [DCT]),
 ('push: an alert is posted after the channel closed', DC, PUSH, "      this.opts.send({ type: 'perps-alert', what });", [DCT]),
 ('push: a send that throws reaches the side', DC, "    try {" + NL + PUSH + NL + "    } catch {", PUSH[2:] + NL + "    if (false) {", [DCT]),

 # ======== the perps side's positions read (perps/side.ts)
 ("read: only the app's subaccount's positions are answered", S, "      return o.reads.marketPositions(ticker);", "      return o.reads.positions();", [ST]),
 ('read: a stopped side answers no position', S, "    if (stopped) throw new Error('the perps side is stopped');", "    if (stopped) return [];", [ST]),

 # ======== the core (core-control.ts)
 ('channel: a stopped side stays on the channel', C, "    return perpsSideStopped || shuttingDown ? undefined : perpsSide;", "    return shuttingDown ? undefined : perpsSide;", [CT]),
 ('channel: the channel never gets the side', C, "        return perpsSideOpen();", "        return undefined;", [CT]),
 ("core-alert: the side's alert never reaches the page", C, "              dataChannel?.perpsAlert(what);", "              void what;", [CT]),
 ("core-alert: a channel that throws reaches the side", C, None, sub(("            try {" + NL + "              dataChannel?.perpsAlert(what);" + NL + "            } catch {", "            dataChannel?.perpsAlert(what);" + NL + "            if (false) {")), [CT]),

 # ======== the validator (validate.ts)
 ('check: a sixth field (a take-profit, reduce-only) passes', V, "  if (keys.length !== PERPS_TICKET_INTENT_KEYS.length || !keys.every((k) => PERPS_TICKET_INTENT_KEYS.includes(k))) return `${who}: bad intent`;", "  if (!PERPS_TICKET_INTENT_KEYS.every((k) => keys.includes(k))) return `${who}: bad intent`;", [VT]),
 ('check: any text passes as the ticker', V, "  const { ticker, side, count, price, stopLossPrice } = v;" + NL + "  if (!isTicker(ticker)) return `${who}: bad intent ticker`;", "  const { ticker, side, count, price, stopLossPrice } = v;" + NL + "  if (typeof ticker !== 'string') return `${who}: bad intent ticker`;", [VT]),
 ('check: any text passes as the side', V, "  if (side !== 'bid' && side !== 'ask') return `${who}: bad intent side`;", "  if (typeof side !== 'string') return `${who}: bad intent side`;", [VT]),
 ('check: a count of zero passes', V, NUM['count'], ANY_NUM['count'], [VT]),
 ('check: a price of zero passes', V, NUM['price'], ANY_NUM['price'], [VT]),
 ('check: a stop-loss price of zero passes', V, NUM['stopLossPrice'], ANY_NUM['stopLossPrice'], [VT]),
 ('check: a count past the safe integers passes', V, NUM['count'], BIG_NUM['count'], [VT]),
 ('check: a price past the safe integers passes', V, NUM['price'], BIG_NUM['price'], [VT]),
 ('check: a stop-loss price past the safe integers passes', V, NUM['stopLossPrice'], BIG_NUM['stopLossPrice'], [VT]),
 ('check: the stop-loss is carried as the entry price', V, "  return { ticker, side, count, price, stopLossPrice };", "  return { ticker, side, count, price, stopLossPrice: price };", [VT]),
 ("check: a take's bad intent passes", V, "      const intent = parsePerpsTicketIntent(data.intent, type);" + NL + "      if (typeof intent === 'string') return bad(intent);" + NL, "      const intent = parsePerpsTicketIntent(data.intent, type);" + NL, [VT]),
 ("check: a Close's or a position read's bad ticker passes", V, "    case 'ticket-perps-position': {" + NL + "      const { ticker } = data;" + NL + "      if (!isTicker(ticker)) return bad(`${type}: bad ticker`);" + NL, "    case 'ticket-perps-position': {" + NL + "      const { ticker } = data;" + NL, [VT]),

 # ======== the form (perps-ticket-model.ts)
 # ---- exactUnits
 ('exact: the whole part is not scaled', U, "BigInt(whole) * 10n ** BigInt(decimals) + ", "BigInt(whole) + ", [UT]),
 ('exact: the fraction is not scaled', U, "BigInt(frac.padEnd(decimals, '0'))", "BigInt(frac)", [UT]),
 ("exact: the fraction's leading zeros are dropped", U, "  const frac = (m[3] ?? m[4] ?? '').replace(/0+$/, '');", "  const frac = (m[3] ?? m[4] ?? '').replace(/0+/, '');", [UT]),
 ('exact: trailing text is ignored', U, r"  const m = /^([+\-−]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))$/.exec(t);", r"  const m = /^([+\-−]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))/.exec(t);", [UT]),
 ('exact: a negative number is read as positive', U, "  if (negative) return { ok: false, why: 'not-positive' };" + NL, "", [UT]),
 ("exact: the typographic minus sign is not a minus", U, "  const negative = m[1] === '-' || m[1] === '−';", "  const negative = m[1] === '-';", [UT]),
 ('exact: extra decimals are dropped silently', U, "  if (frac.length > decimals) return { ok: false, why: 'too-many-decimals' };" + NL, "", [UT]),
 ('exact: a value past the safe integers passes', U, "  if (units > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, why: 'too-large' };" + NL, "", [UT]),
 ('exact: zero passes', U, "  if (units === 0n && frac.length === 0) return { ok: false, why: 'not-positive' };" + NL, "", [UT]),
 # ---- the side
 ('direction: a long goes as an ask and a short as a bid', U, "side: form.side === 'long' ? 'bid' : 'ask'", "side: form.side === 'long' ? 'ask' : 'bid'", [UT]),
 # ---- the stop's side of the price
 ("stop: a long's stop above its price passes", U, "if (form.side === 'long' && stop.units >= price.units)", "if (false)", [UT]),
 ("stop: a long's stop at its price passes", U, "if (form.side === 'long' && stop.units >= price.units)", "if (form.side === 'long' && stop.units > price.units)", [UT]),
 ("stop: a short's stop below its price passes", U, "if (form.side === 'short' && stop.units <= price.units)", "if (false)", [UT]),
 ("stop: a short's stop at its price passes", U, "if (form.side === 'short' && stop.units <= price.units)", "if (form.side === 'short' && stop.units < price.units)", [UT]),
 # ---- each field's units
 ('form: the quantity is read in price units', U, "  const count = exactUnits(form.quantityText, COUNT_DECIMALS);", "  const count = exactUnits(form.quantityText, PRICE_DECIMALS);", [UT]),
 ('form: the limit price is read in count units', U, "  const price = exactUnits(form.priceText, PRICE_DECIMALS);", "  const price = exactUnits(form.priceText, COUNT_DECIMALS);", [UT]),
 ('form: the stop-loss is read in count units', U, "  const stop = exactUnits(form.stopText, PRICE_DECIMALS);", "  const stop = exactUnits(form.stopText, COUNT_DECIMALS);", [UT]),
 ('form: the limit and the stop-loss prices are swapped', U, "count: count.units, price: price.units, stopLossPrice: stop.units", "count: count.units, price: stop.units, stopLossPrice: price.units", [UT]),
 # ---- the owner's 111a: Close is offered when the positions read failed
 ('close: a failed read hides the Close', U, "  if (read.positions === null) return true;", "  if (read.positions === null) return false;", [UT]),
]

GROUPS = {
    'intent': "the take's intent to the side: a take, its stop-loss as a bracket with no take-profit, the side, the count and the price (100a)",
    'market': 'a ticker outside PERPS_MARKETS is refused before the side',
    'none': 'with no perps side, a take, a Close and a position read are refused unavailable',
    'refuse': 'a position read refused before the side is told its error, never no position',
    'take': "a take's result as the page is told it: never placed when it was not, never the order key or ID",
    'close': "a Close's result as the page is told it, never closed when it was not; the market asked",
    'unknown': 'a take or a Close that throws is told unknown, never refused',
    'position': 'the position read: the market asked, each position as its sign and subaccount type only; a failed read is read-failed',
    'route': 'the perps requests go to the perps side, not the event ticket service',
    'pool': "the perps requests count toward the ticket's order pool",
    'push': 'the perps alert push goes through reply (nothing once closed) and never throws',
    'read': "the side's positionsIn keeps only that market, and answers [] with no read once stopped",
    'channel': 'the channel gets the perps side only while it runs (perpsSideOpen)',
    'core-alert': "the side's alert reaches the attached page, guarded",
    'check': "the validator's perps intent: exactly five fields, the ticker, bid or ask, positive safe integers (decision 48)",
    'exact': "exactUnits: exact decimal text to integer units, and its refusals",
    'direction': 'a long is a bid and a short an ask',
    'stop': "a long's stop below its price, a short's above",
    'form': "toPerpsIntent's units: quantity in 0.01 contracts, prices in $0.000001",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
