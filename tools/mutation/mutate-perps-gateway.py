"""Mutation checks for the perps gateway, part 5d-1, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/perps/gateway.ts (tests: packages/core/src/perps/gateway.test.ts): an entry and its stop, the perps phase's step 5d-1
(decisions 30 and 33 to 44; docs/perps-gateway.md, "5d-1: an entry and its stop"). The limits themselves (`judgeEntry`) are mutate-perps.py's.
What the entries aim at, one per rule whose failure would cost the most:
- the checks before the reads fail closed: the environment, a press under way, the trading lock, the app's margin group, the margin feed
  for a resting entry;
- an add goes only while the position's stop is active, and the limits' refusal stops the entry;
- the checks are looked at again before the send, and the create's own last look is the gateway's;
- the create's request: a take immediate-or-cancel, a resting entry post-only with `cancel_order_on_pause`, `taker_at_cross`, the margin
  group (decision 44);
- one intent at a time;
- the stop at the first fill: set at all, counted only when `active`, a read that skipped a trigger proving nothing, a refused stop
  closed at once (decision 33);
- isolated margin: a position on another kind of subaccount, or one never confirmed, closed at once (decision 38);
- the feed dropping cancels the resting entries, and the watch reads them (decision 44);
- a refusal Kalshi gave counts toward the shared error alarm.

Not entries, on purpose: the log lines' wording; the `within` deadline's plumbing (a read that never answers is the reads' tests' case,
each refused); the defensive catches around a listener or the logger.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
G = 'packages/core/src/perps/gateway.ts'
T = 'packages/core/src/perps/gateway.test.ts'

M = [
 # ---- the checks before the reads
 ('check: only a synthetic run counts as simulated', G, "if (o.synthetic !== false || o.environment !== 'production') return 'simulated';", "if (o.synthetic === true) return 'simulated';", [T]),
 ('check: only a plain true is a press under way', G, "if (o.stopping.isStopping() !== false) return 'stopping';", "if (o.stopping.isStopping() === true) return 'stopping';", [T]),
 ('check: the trading lock is not looked at', G, "      if (o.tradingLocked() !== false) return 'locked';" + NL, "", [T]),
 ('check: an entry goes with no margin group', G, "    if (groupNow() === undefined) return 'no-order-group';" + NL, "", [T]),
 ('check: an entry goes while the start-up runs', G, "        if (o.startedUp() !== true) return 'starting';", "        void o.startedUp();", [T]),
 ("check: an entry goes when the start-up's look throws", G, "        if (o.startedUp() !== true) return 'starting';" + NL + "      } catch {" + NL + "        return 'starting';", "        if (o.startedUp() !== true) return 'starting';" + NL + "      } catch {" + NL + "        void 0;", [T]),
 ('check: a resting entry goes with the feed down', G, "        if (o.feedLive() !== true) return 'feed-not-live';" + NL, "", [T]),
 # ---- the add and the limits
 ('add: an add goes with no active stop', G, "!read.triggers.some((t) => t.ticker === ticker && t.status === 'active' && (t.kind === 'trailing' || t.stopLossPrice !== undefined))) return refuse('no-active-stop');", "false) return refuse('no-active-stop');", [T]),
 ('limits: the limits do not stop the entry', G, "    if (!verdict.ok) return refuse(verdict.refused);" + NL, "", [T]),
 # ---- the looks again and the create
 ('again: the checks are not looked at again before the send', G, "    const again = checkWord(resting) ?? (closingIn(ticker) ? 'closing' : undefined);" + NL + "    if (again !== undefined) return refuse(again);" + NL, "", [T]),
 ('create: the last look always lets it go', G, "{ mayStillSend: () => checkWord(resting) === undefined && !closingIn(ticker) && groupNow() === group && fillEpoch === epoch }", "{ mayStillSend: () => true }", [T]),
 ("wait: the create's last look ignores a fill after the reads", G, " && groupNow() === group && fillEpoch === epoch }", " && groupNow() === group }", [T]),
 ("wait: another fill's position doesn't move the wait", G, "              w.need = { size: Math.abs(fill.postPosition), untilMs: w.need.untilMs };" + NL, "", [T]),
 # ---- the third review: one known position per market, the subaccount, a stop's partial exit, the feed's drop, "not found"
 ("known: another entry's fill doesn't move the known position", G, "    m.known = (m.known ?? e.judgedPosition) + (e.intent.side === 'bid' ? delta : -delta);", "    m.known = e.judgedPosition + (e.intent.side === 'bid' ? delta : -delta);", [T]),
 ("known: the read an entry is judged on isn't the known position", G, "    if (judgedMarket !== undefined) judgedMarket.known = ownIn(positions, ticker).reduce((sum, p) => sum + p.position, 0);" + NL, "", [T]),
 ("own: a hand position on cross counts in the known position", G, "return ps.filter((p) => p.ticker === ticker && (sub !== undefined ? p.subaccount === sub : p.subaccountType === 'isolated'));", "return ps.filter((p) => p.ticker === ticker);", [T]),
 ("closefill: a close's answer doesn't move the known position", G, "        co.answered = fillCount;" + NL + "        applyClose(co, true);", "        co.answered = fillCount;", [T]),
 ("closefill: the feed's and the answer's counts add up (a fill counted twice)", G, "    const now = Math.max(co.fed, co.answered);", "    const now = co.fed + co.answered;", [T]),
 ("closefill: the feed's fill outside the named subaccount doesn't move it", G, "          applyClose(co, !named);", "          applyClose(co, false);", [T]),
 ('isolated: with no subaccount named, a hand position on cross decides it', G, "        return open.some((p) => p.subaccountType === 'isolated') ? 'yes' : 'no';", "        return open.every((p) => p.subaccountType === 'isolated') ? 'yes' : 'no';", [T]),
 ("isolated: a position found on cross after a failed stop is only alerted", G, "          closeNow(ticker, 'not-isolated');" + NL + "        }", "        }", [T]),
 ('account: a fill in another subaccount moves the wait', G, "const ownAccount = w !== undefined && w.subaccount !== undefined && fill.subaccount === w.subaccount;", "const ownAccount = w !== undefined;", [T]),
 ('account: a hand position closing ends the wait', G, "const own = e !== undefined || co !== undefined || (closed.subaccount !== undefined && fill.subaccount === closed.subaccount);", "const own = true;", [T]),
 ("system: a stop's partial exit doesn't set the stop again", G, "            requestStop(fill.ticker, 'set');" + NL, "", [T]),
 ("cross: a later fill on cross isn't set again", G, "          if (wasProtecting && m?.isolatedHint === 'no') requestStop(e.intent.ticker, 'set');" + NL, "", [T]),
 ("blind: a feed drop doesn't mark the markets reopened", G, "          m.reopened = true;" + NL, "", [T]),
 ('notfound: a read that finds nothing settles nothing', G, "      } else if (read.kind === 'not-found') await settleNotFound(e);" + NL, "      }" + NL, [T]),
 ('notfound: an entry Kalshi never finds is counted forever', G, "    if (e.notFound >= LOOKUP_TRIES && !e.ended) {", "    if (false) {", [T]),
 ("givenup: a given-up entry isn't marked when its position closes", G, "(x.ended && !x.givenUp)) continue;", "x.ended) continue;", [T]),
 ('topup: an app order shown with less resting counts twice', G, "restingOrders = restingOrders.map((r, j) => (j === i ? { ...r, remaining: x.resting } : r));", "restingOrders = [...restingOrders, { ...restingOrders[i]!, remaining: x.resting - restingOrders[i]!.remaining }];", [T]),
 ("stopped: an add's trigger read goes after stop()", G, "      return refuse('reads-failed');" + NL + "    }" + NL + "    if (stopped) return refuse('stopped');" + NL, "      return refuse('reads-failed');" + NL + "    }" + NL, [T]),
 ("hint: the feed's hint is used more than once", G, "    if (hintOf !== undefined) hintOf.isolatedHint = undefined;" + NL, "", [T]),
 ('create: a take rests', G, "      timeInForce: intent.take ? 'immediate_or_cancel' : 'good_till_canceled'," + NL, "      timeInForce: 'good_till_canceled'," + NL, [T]),
 ('create: a resting entry is not post-only', G, "      postOnly: !intent.take," + NL, "      postOnly: false," + NL, [T]),
 ('create: a resting entry is not cancelled on a pause', G, "      cancelOrderOnPause: !intent.take," + NL, "      cancelOrderOnPause: false," + NL, [T]),
 ('create: an entry cancels the account\'s own resting order at a cross', G, "      selfTradePrevention: 'taker_at_cross'," + NL, "      selfTradePrevention: 'maker'," + NL, [T]),
 ('create: the entry carries no group', G, "      orderGroupId: group," + NL, "", [T]),
 ('turn: the intents do not wait for each other', G, "      const mine = turn.then(() => checkAndSend(intent));", "      const mine = Promise.resolve().then(() => checkAndSend(intent));", [T]),
 ('alarm: a refusal Kalshi gave is not counted', G, "      if (outcome.status !== 0) noteAlarm();" + NL, "", [T]),
 # ---- the stop at the first fill (decision 33)
 ('stop: no stop is set at the first fill', G, "    requestStop(e.intent.ticker, 'set');" + NL, "", [T]),
 ('stop: a stop set in any status counts as active', G, "const active = (out.kind === 'set' && out.trigger.status === 'active') ||", "const active = out.kind === 'set' ||", [T]),
 ('stop: a read that skipped a trigger confirms it', G, "read.kind === 'ok' && read.skipped === 0 && read.triggers.some((t) => t.status === 'active' && matches(t, ticker, stop))) return true;", "read.kind === 'ok' && read.triggers.some((t) => t.status === 'active' && matches(t, ticker, stop))) return true;", [T]),
 ('stop: a trigger of the kind with other legs confirms it', G, "    if (stop.kind === 'bracket') return (t.stopLossPrice ?? null) === stop.stopLossPrice && (t.takeProfitPrice ?? null) === stop.takeProfitPrice;", "    if (stop.kind === 'bracket') return true;", [T]),
 ('stop: a stop Kalshi refused is not closed at once', G, "      closeNow(ticker, 'stop-refused');" + NL, "", [T]),
 ('stop: a stop never confirmed is not closed at once', G, "      closeNow(ticker, 'stop-unconfirmed');" + NL + "      alertIfNotIsolated(ticker);" + NL + "      return;" + NL + "    }" + NL + "    log('perps gateway: the stop is active');", "      alertIfNotIsolated(ticker);" + NL + "      return;" + NL + "    }" + NL + "    log('perps gateway: the stop is active');", [T]),
 # ---- one stop per market, and later fills (the owner's 86a and 85a)
 ("market: a later entry's stop doesn't become the market's", G, "    else m.stop = intent.stop;" + NL, "    else void m;" + NL, [T]),
 ('later: a later fill re-checks nothing', G, "    requestStop(e.intent.ticker, 'recheck');" + NL, "", [T]),
 ('later: an active stop is set again anyway', G, "        if (await stopActive(ticker, stop, 1)) return;" + NL, "", [T]),
 ('closed: a position that closed leaves the resting entries', G, "if (fill.postPosition === 0 && typeof fill.ticker === 'string') {", "if (false) {", [T]),
 # ---- settling (the review's 5)
 ('settling: an entry goes while a stop is being set', G, "    if (settlingCount > 0 || [...byKey.values()].some((x) => x.lookingUp || (!x.ended && x.orderId !== undefined && !x.restingKnown))) return 'settling';" + NL, "", [T]),
 ("settling: the app's own resting entries are not counted", G, "      if (i < 0) restingOrders = [...restingOrders, { ticker: x.intent.ticker", "      if (false) restingOrders = [...restingOrders, { ticker: x.intent.ticker", [T]),
 ('settling: an entry goes while an entry found through the feed is unread', G, " || (!x.ended && x.orderId !== undefined && !x.restingKnown)", "", [T]),
 # ---- the wait after a fill (the owner's 87a)
 ('wait: an entry goes before the positions read shows the fill', G, "      else return refuse('settling');" + NL, "", [T]),
 ('wait: a fill the count learns sets no wait', G, "    if (e.filled > before) noteFill(e, e.filled - before);" + NL, "", [T]),
 ('wait: the wait never ends by time', G, "      if (shown >= m.need.size || now() >= m.need.untilMs) m.need = undefined;", "      if (shown >= m.need.size) m.need = undefined;", [T]),
 # ---- a position that reopens, an unknown entry found, an add's stop, the feed's margin hint
 ('reopen: a reopened position is only re-checked', G, "const runMode = mode === 'recheck' && m.reopened ? 'set' : mode;", "const runMode = mode;", [T]),
 ('found: an entry found after its lookups gave up stays ended', G, "      if (e.givenUp) {" + NL + "        e.givenUp = false;" + NL + "        e.ended = false;" + NL + "      }" + NL, "", [T]),
 ('found: an entry known only from the feed is not cancelled', G, "(e.restingKnown && e.resting <= 0)) return Promise.resolve();", "e.resting <= 0) return Promise.resolve();", [T]),
 # ---- a close under way (decision 45)
 ('closing: an entry goes while a close runs in its market', G, "    if (closingIn(given.ticker)) return refuse('closing');" + NL, "", [T]),
 ("closing: the create's last look ignores a close", G, " && !closingIn(ticker) && groupNow() === group", " && groupNow() === group", [T]),
 ("closing: a close's cancels skip the market's resting entries", G, "        await Promise.all(mine.filter((x) => x.orderId !== undefined).map((x) => cancelEntry(x, 'closing').catch(() => undefined)));" + NL, "", [T]),
 ('add: a take-profit-only bracket counts as a stop', G, " && (t.kind === 'trailing' || t.stopLossPrice !== undefined)", "", [T]),
 ('hint: a fill on any subaccount counts as isolated', G, "m.isolatedHint = fill.subaccountType === 'isolated' ? 'yes' : 'no';", "m.isolatedHint = 'yes';", [T]),
 # ---- isolated margin (decision 38)
 ('isolated: a position on any subaccount counts as isolated', G, "return open.every((p) => p.subaccountType === 'isolated') ? 'yes' : 'no';", "return 'yes';", [T]),
 ('isolated: a position not confirmed isolated is not closed', G, "    closeNow(ticker, 'not-isolated');" + NL + "  };", "  };", [T]),
 # ---- the watch and the feed (decision 44)
 ('watch: a resting entry\'s read learns nothing', G, "        e.notFound = 0;" + NL + "        learn(e, read.order.fillCount, read.order.remainingCount);" + NL, "        e.notFound = 0;" + NL, [T]),
 ('feed: a drop leaves the resting entries', G, "        cancelResting();" + NL, "", [T]),
 ('feed: the cancel is not tried again while the feed stays down', G, "      cancelIfFeedDown(e);" + NL + "      if (e.closedInFlight) void cancelEntry(e, 'closed');" + NL + "    } catch {" + NL, "      if (e.closedInFlight) void cancelEntry(e, 'closed');" + NL + "    } catch {" + NL, [T]),
 # a cancel's answer ends nothing by itself: the order is read after it, so a fill the dropping feed missed still gets its stop
 ("feed: a cancel's answer ends the entry unread", G, "        if (read.kind === 'ok') learn(e, read.order.fillCount, read.order.remainingCount);" + NL + "        else if (read.kind === 'not-found') await settleNotFound(e);" + NL, "        endEntry(e);" + NL, [T]),
 ('feed: an entry placed while the feed dropped is left resting', G, "      learn(e, outcome.fillCount, outcome.remainingCount);" + NL + "      if (!e.ended) watch(e);" + NL, "      learn(e, outcome.fillCount, outcome.remainingCount);" + NL + "      if (!e.ended) watch(e);" + NL + "      const cancelIfFeedDown = (_e: Entry): void => undefined;" + NL, [T]),
 ('closed: an entry in flight when its position closed is left resting', G, "      if (e.closedInFlight) void cancelEntry(e, 'closed');" + NL + "      return { kind: 'placed',", "      return { kind: 'placed',", [T]),
 ('closed: an entry in flight when its position closed is not marked', G, "              x.closedInFlight = true;" + NL, "", [T]),
 # ---- where a fill landed, in fixed words (the owner's 115b)
 ("where: a fill's margin is never named", G, "          log(`perps gateway: a fill of the app's is on ${marginKindOf(fill.subaccountType)}, in ${subaccountClassOf(fill.subaccount)}`);" + NL, "", [T]),
 ("where: the subaccount's number is logged", G, "  if (n === 0) return 'the primary account';", "  if (n >= 0) return `subaccount ${n}`;", [T]),
 ("where: any kind text Kalshi sends is logged", G, "  return typeof kind === 'string' && MARGIN_KINDS.has(kind) ? `${kind} margin` : 'an unnamed kind of margin';", "  return typeof kind === 'string' ? `${kind} margin` : 'an unnamed kind of margin';", [T]),
]

GROUPS = {
    'where': "where an app entry's fill landed, in fixed words, never a number or Kalshi's text (115b)",
    'check': 'the checks before the reads fail closed: the environment, a press, the lock, the margin group, the feed for a resting entry',
    'add': 'an add goes only while the position\'s stop is active',
    'limits': 'the limits\' refusal stops the entry',
    'again': 'the checks are looked at again before the send',
    'create': "the create's request and its last look (decision 44)",
    'turn': 'one intent at a time',
    'alarm': 'a refusal Kalshi gave counts toward the shared error alarm',
    'stop': 'the stop at the first fill: set, counted only when active and as sent, a refused or unconfirmed one closed at once (decision 33)',
    'market': "one stop per market: the latest entry's (86a)",
    'later': "a later fill re-checks the market's stop, and sets it again unless it is active as sent (85a)",
    'closed': "a position that closes cancels the app's resting entries in its market (85a)",
    'settling': "no entry while a stop is being set, an entry looked up or one found unread, and the app's own resting entries count by order ID",
    'wait': "after the app's own fill, no entry until a positions read shows it, for at most 30 s (87a)",
    'reopen': "a position that reopens after closing gets its stop set, not re-checked",
    'found': "an entry of unknown outcome found late is protected and can be cancelled",
    'hint': "the feed's subaccount kind confirms isolated margin, or not (decision 38)",
    'known': 'one known position per market: the judged read plus every fill of the app\'s own (87a)',
    'account': "only a fill in the app's own subaccount moves the wait",
    'system': "a system fill leaving the app's position open sets the stop again",
    'cross': 'a later fill on another kind of subaccount sets the stop again (decision 38)',
    'blind': 'a feed drop makes each market\'s next fill set its stop',
    'notfound': 'an order Kalshi answers "not found" is looked up by its client order ID, and dropped after LOOKUP_TRIES',
    'givenup': 'an entry whose lookups gave up is marked when its position closes',
    'topup': "the app's own resting order is counted once",
    'stopped': 'no read after stop()',
    'closing': 'a close under way refuses entries in its market, and its cancels come first (decisions 37 and 45)',
    'own': "the known position counts the app's own positions only",
    'closefill': "a close's fills move the known position toward 0, once (93a)",
    'isolated': 'a position not on isolated margin, or not confirmed, closed at once (decision 38)',
    'watch': 'a resting entry is read as the feed\'s backstop (decision 44)',
    'feed': 'the feed dropping cancels the resting entries (decision 44)',
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
