"""Mutation checks for the perps reads, part 5e-1, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/perps/reads.ts (tests: packages/core/src/perps/reads.test.ts): the reads the perps gateway and its closes take
(the perps phase's step 5e-1; decision 46, and 44 and 35). The shared error alarm, 5e-1's other part, is mutate-gateway-stops.py's. What
the entries aim at, one per rule whose failure would cost the most:
- every read rejects with no read key, and never resolves to a made-up value;
- the market's view: `active` only when the market, its halt sources and the exchange all say so; the liquidation mark; the minimum
  quantity; the book's best prices; the ticker asked;
- the resting orders: every page, every market; a read that isn't whole (failed, skipped, a repeated cursor, too many pages) rejects;
- the taker rate of the market asked;
- the day's loss: the fills from a minute before the local day, the funding of every UTC date the day touches;
- the settled funds, with Kalshi's null passed through.

Not entries, on purpose: the rejections' wording; the priority passed (the limiter's order, not a money rule); the shape checks of
values the parsers already check (a wrong shape there rejects either way).
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
R = 'packages/core/src/perps/reads.ts'
T = 'packages/core/src/perps/reads.test.ts'

M = [
 # ---- the key
 ('key: a read with no key goes on', R, "    if (!isObject(auth)) fail('no read key');" + NL, "", [T]),
 ('key: the resting read asks no key', R, "    async resting() {" + NL + "      key();", "    async resting() {", [T]),
 # ---- the market's view
 ('active: a market not active counts as active', R, "        active: m.status === 'active' && m.haltSources.length === 0 &&", "        active: m.haltSources.length === 0 &&", [T]),
 ('active: a halted market counts as active', R, "        active: m.status === 'active' && m.haltSources.length === 0 &&", "        active: m.status === 'active' &&", [T]),
 ("active: the exchange's trading pause is ignored", R, " && status.exchangeActive === true && status.tradingActive === true,", " && status.exchangeActive === true,", [T]),
 ("active: the exchange's maintenance is ignored", R, " && status.exchangeActive === true && status.tradingActive === true,", " && status.tradingActive === true,", [T]),
 ('market: a read of another market is taken', R, "      if (m.ticker !== t) fail('the market read is of another market');" + NL + "      if (typeof m.status", "      if (typeof m.status", [T]),
 ('market: no minimum quantity goes on', R, "      if (m.minimumQuantity === null || m.minimumQuantity === undefined) fail('the market gave no minimum quantity');" + NL + "      if (!isUnits(m.minimumQuantity, 1)) fail('the market could not be read');" + NL, "", [T]),
 ('market: no mark goes on', R, "      if (mark === null || mark === undefined) fail('the market gave no mark');" + NL + "      if (!isObject(mark) || !isUnits(mark.price, 0)) fail('the market could not be read');" + NL, "", [T]),
 ('market: the settlement mark is used', R, "      const mark: unknown = m.liquidationMark;", "      const mark: unknown = m.settlementMark;", [T]),
 ('market: the best bid is the ask', R, "      const bestBid = bestOf(book.bids, true);", "      const bestBid = bestOf(book.asks, true);", [T]),
 ("market: an entry's best price needs no size", R, "  if (sized && !isUnits(top.count, 1)) fail('the book could not be read');" + NL, "", [T]),
 ("active: a scheduled market's closed hours are ignored", R, "      const open = m.schedule === null || (isObject(m.schedule) && m.schedule.isOpen === true);", "      const open = true;", [T]),
 ('market: the book is read deeper than its best', R, "o.market.orderbook(t, { depth: 1 }, opts()), o.account.exchangeStatus(", "o.market.orderbook(t, {}, opts()), o.account.exchangeStatus(", [T]),
 ('market: an empty side gives a price', R, "  if (side.length === 0) return null;", "  if (side.length === 0) return 0;", [T]),
 # ---- the resting orders
 ('resting: only the first page is read', R, "        if (read.cursor === '') return out;", "        return out;", [T]),
 ('resting: a failed read gives none', R, "        if (read.kind === 'failed') fail('a read of the resting orders failed');", "        if (read.kind === 'failed') return out;", [T]),
 ('resting: a page that skipped an order is whole', R, "        if (read.skipped !== 0) fail('a page of the resting orders had an order it could not read');" + NL, "", [T]),
 ('resting: a full page with no cursor is the whole list', R, "        if (read.orders.length >= PAGE_LIMIT && read.cursor === '') fail('a full page of the resting orders gave no cursor');" + NL, "", [T]),
 ('resting: a repeated cursor is followed', R, "        if (cursors.has(read.cursor)) fail('a cursor of the resting orders repeated');" + NL, "", [T]),
 ('resting: more pages than a read takes give what was read', R, "      return fail('the resting orders had more pages than a read takes');", "      return out;", [T]),
 ('resting: an order with nothing resting counts', R, "          if (x.remainingCount === 0) continue;" + NL, "", [T]),
 ('resting: the count is what has filled', R, "remaining: x.remainingCount };", "remaining: x.fillCount as number };", [T]),
 # ---- the taker rate
 ('rate: the maker rate is given', R, "rates.taker.get(t)", "(rates as unknown as { maker: Map<string, unknown> }).maker.get(t)", [T]),
 # ---- the day's loss
 ('day: the fills start at the day, not a minute before', R, "      const minTs = Math.floor((startMs - FILLS_LEAD_MS) / 1000);", "      const minTs = Math.floor(startMs / 1000);", [T]),
 ('day: the fills start in milliseconds', R, "      const minTs = Math.floor((startMs - FILLS_LEAD_MS) / 1000);", "      const minTs = startMs - FILLS_LEAD_MS;", [T]),
 ("day: the funding's last date is the next day's", R, "endDate: utcDate(endMs - 1)", "endDate: utcDate(endMs)", [T]),
 ("day: the funding's first date is the day's last", R, "{ startDate: utcDate(startMs),", "{ startDate: utcDate(endMs - 1),", [T]),
 ("day: a day not holding now is taken", R, " || !(day.startMs <= at && at < day.endMs)) {", ") {", [T]),
 # ---- the settled funds
 ("funds: another subaccount's balance is read", R, "      const mine = balance.subaccounts.filter((b) => b.subaccount === subaccount);", "      const mine = balance.subaccounts.filter((b) => b.subaccount !== subaccount).slice(0, 1);", [T]),
 ("funds: a subaccount the balance leaves out reads as nothing", R, "      if (mine.length === 0) fail('the balance gave no entry for the subaccount');", "      if (mine.length === 0) return 0;", [T]),
 # ---- the close's market read (decision 45's 90a): lenient, but never another market's or a bad tick
 ("close: a read of another market is taken for a close", R, "      if (m.ticker !== t) fail('the market read is of another market');" + NL + "      if (!isUnits(m.tickSize, 1))", "      if (!isUnits(m.tickSize, 1))", [T]),
 ("close: a close's tick size is not checked", R, "      if (!isUnits(m.tickSize, 1)) fail('the market could not be read');" + NL + "      if (!isObject(book)) fail('the book could not be read');" + NL + "      const view: PerpCloseMarketView", "      if (!isObject(book)) fail('the book could not be read');" + NL + "      const view: PerpCloseMarketView", [T]),
 ("close: a close's best price needs a size", R, "bestBid: bestOf(book.bids, false), bestAsk: bestOf(book.asks, false) };", "bestBid: bestOf(book.bids, true), bestAsk: bestOf(book.asks, true) };", [T]),
 ("close: the close's read also reads the exchange status", R, "      const [m, book] = await Promise.all([o.market.market(t, opts()), o.market.orderbook(t, { depth: 1 }, opts())]);", "      const [m, book] = await Promise.all([o.market.market(t, opts()), o.market.orderbook(t, { depth: 1 }, opts()), o.account.exchangeStatus(opts())]);", [T]),
 ("market: the market's positions name a subaccount", R, "const got = await o.account.positions(auth, { ticker: t }, opts());", "const got = await o.account.positions(auth, { ticker: t, subaccount: sub() }, opts());", [T]),
 ("market: the market's positions read every market", R, "const got = await o.account.positions(auth, { ticker: t }, opts());", "const got = await o.account.positions(auth, {}, opts());", [T]),
 ("market: another market's position is taken", R, "      if (!got.every((p) => p.ticker === t)) fail(\"the positions read gave another market's\");" + NL, "", [T]),
 ("close: the closer's reads take the entry's market", R, "  return { market: r.closeMarket, positions: r.positions };", "  return { market: (r as unknown as PerpsReads).market, positions: r.positions };", [T]),
]

GROUPS = {
    'market': "every subaccount's positions in one market, for the ticket and the closer's outside close: no subaccount named, never another market's (decision 50's 121a)",
    'close': "the close's own market read: no mark, minimum or status needed, but never another market's or a bad tick (decision 45's 90a)",
    'key': 'every read rejects with no read key',
    'active': 'a market counts as active only when it, its halt sources and the exchange all say so',
    'market': "the market's view: the ticker asked, the minimum quantity, the liquidation mark, the book's best prices",
    'resting': 'every resting order, every page, every subaccount; a read that is not whole rejects',
    'rate': "the market's taker rate",
    'day': "the day's loss: fills from a minute before the local day, the funding of every UTC date it touches",
    'funds': "the settled funds, Kalshi's null passed through",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
