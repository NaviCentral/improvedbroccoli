"""Mutation checks for the perps gateway, part 5d-1, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/perps/gateway.ts (tests: packages/core/src/perps/gateway.test.ts): an entry and its stop, the perps phase's step 5d-1
(decisions 30, 33 to 44, 49 and 50; docs/perps-gateway.md, "5d-1: an entry and its stop" and "5f-2: on the app's subaccount"). The limits themselves (`judgeEntry`) are mutate-perps.py's.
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
- the app's subaccount (decisions 49 and 50): none refuses; the create, the stop, its reads and the cancels name it; a fill outside it,
  or a position never confirmed there, alerted and closed at once (120a); what the app put outside it, the cap of that close (130a);
- a trailing stop refused until step 8 (119a);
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
 ('again: the checks are not looked at again before the send', G, "    const again = checkWord(resting) ?? (closingIn(ticker) ? 'closing' : subNow() !== account ? 'no-subaccount' : undefined);" + NL + "    if (again !== undefined) return refuse(again);" + NL, "", [T]),
 ('create: the last look always lets it go', G, "        mayStillSend: () => checkWord(resting) === undefined && !closingIn(ticker) && groupNow() === group && subNow() === account && fillEpoch === epoch,", "        mayStillSend: () => true,", [T]),
 ("wait: the create's last look ignores a fill after the reads", G, " && subNow() === account && fillEpoch === epoch,", " && subNow() === account,", [T]),
 ("wait: another fill's position doesn't move the wait", G, "              w.need = { size: Math.abs(fill.postPosition), untilMs: w.need.untilMs };" + NL, "", [T]),
 # ---- the third review: one known position per market, the subaccount, a stop's partial exit, the feed's drop, "not found"
 ("known: another entry's fill doesn't move the known position", G, "    m.known = (m.known ?? e.judgedPosition) + (e.intent.side === 'bid' ? delta : -delta);", "    m.known = e.judgedPosition + (e.intent.side === 'bid' ? delta : -delta);", [T]),
 ("known: the read an entry is judged on isn't the known position", G, "    if (judgedMarket !== undefined) judgedMarket.known = ownIn(positions, ticker, account).reduce((sum, p) => sum + p.position, 0);" + NL, "", [T]),
 ("own: another subaccount's position counts in the known position", G, "    ps.filter((p) => p.ticker === ticker && p.subaccount === account);", "    ps.filter((p) => p.ticker === ticker);", [T]),
 ("closefill: a close's answer doesn't move the known position", G, "        co.answered = fillCount;" + NL + "        applyClose(co, true);", "        co.answered = fillCount;", [T]),
 ("closefill: the feed's and the answer's counts add up (a fill counted twice)", G, "    const now = Math.max(co.fed, co.answered);", "    const now = co.fed + co.answered;", [T]),
 ("closefill: the feed's fill outside the named subaccount doesn't move it", G, "          applyClose(co, !named);", "          applyClose(co, false);", [T]),
 ('account: a fill in another subaccount moves the wait', G, "const ownAccount = w !== undefined && fill.subaccount === ownAccountOf(w);", "const ownAccount = w !== undefined;", [T]),
 ('account: a hand position closing ends the wait', G, "const own = e !== undefined || co !== undefined || fill.subaccount === ownAccountOf(closed);", "const own = true;", [T]),
 ("system: a stop's partial exit doesn't set the stop again", G, "            requestStop(fill.ticker, 'set');" + NL, "", [T]),
 ("outside: a later app fill outside isn't run again", G, "          if (wasProtecting && m?.placeHint === 'outside') requestStop(e.intent.ticker, 'set');" + NL, "", [T]),
 ("blind: a feed drop doesn't mark the markets reopened", G, "          m.reopened = true;" + NL, "", [T]),
 ('notfound: a read that finds nothing settles nothing', G, "      } else if (read.kind === 'not-found') await settleNotFound(e);" + NL, "      }" + NL, [T]),
 ('notfound: an entry Kalshi never finds is counted forever', G, "    if (e.notFound >= LOOKUP_TRIES && !e.ended) {", "    if (false) {", [T]),
 ("givenup: a given-up entry isn't marked when its position closes", G, "(x.ended && !x.givenUp)) continue;", "x.ended) continue;", [T]),
 ('topup: an app order shown with less resting counts twice', G, "restingOrders = restingOrders.map((r, j) => (j === i ? { ...r, remaining: x.resting } : r));", "restingOrders = [...restingOrders, { ...restingOrders[i]!, remaining: x.resting - restingOrders[i]!.remaining }];", [T]),
 ("stopped: an add's trigger read goes after stop()", G, "      return refuse('reads-failed');" + NL + "    }" + NL + "    if (stopped) return refuse('stopped');" + NL, "      return refuse('reads-failed');" + NL + "    }" + NL, [T]),
 ("hint: the feed's hint is used more than once", G, "    m.placeHint = undefined;" + NL + "    if (hint === 'outside') {", "    if (hint === 'outside') {", [T]),
 ('create: a take rests', G, "      timeInForce: intent.take ? 'immediate_or_cancel' : 'good_till_canceled'," + NL, "      timeInForce: 'good_till_canceled'," + NL, [T]),
 ('create: a resting entry is not post-only', G, "      postOnly: !intent.take," + NL, "      postOnly: false," + NL, [T]),
 ('create: a resting entry is not cancelled on a pause', G, "      cancelOrderOnPause: !intent.take," + NL, "      cancelOrderOnPause: false," + NL, [T]),
 ('create: an entry cancels the account\'s own resting order at a cross', G, "      selfTradePrevention: 'taker_at_cross'," + NL, "      selfTradePrevention: 'maker'," + NL, [T]),
 ('create: the entry carries no group', G, "      orderGroupId: group," + NL, "", [T]),
 ('turn: the intents do not wait for each other', G, "      const mine = turn.then(() => checkAndSend(intent));", "      const mine = Promise.resolve().then(() => checkAndSend(intent));", [T]),
 ('alarm: a refusal Kalshi gave is not counted', G, "      if (outcome.status !== 0) {" + NL + "        noteAlarm();", "      if (outcome.status !== 0) {" + NL + "        void 0;", [T]),
 # ---- the stop at the first fill (decision 33)
 ('stop: no stop is set at the first fill', G, "    requestStop(e.intent.ticker, 'set');" + NL, "", [T]),
 ('stop: a stop set in any status counts as active', G, "const active = (out.kind === 'set' && out.trigger.status === 'active') ||", "const active = out.kind === 'set' ||", [T]),
 ('stop: a read that skipped a trigger confirms it', G, "read.kind === 'ok' && read.skipped === 0 && read.triggers.some((t) => t.status === 'active' && matches(t, ticker, stop))) return true;", "read.kind === 'ok' && read.triggers.some((t) => t.status === 'active' && matches(t, ticker, stop))) return true;", [T]),
 ('stop: a trigger of the kind with other legs confirms it', G, "    if (stop.kind === 'bracket') return (t.stopLossPrice ?? null) === stop.stopLossPrice && (t.takeProfitPrice ?? null) === stop.takeProfitPrice;", "    if (stop.kind === 'bracket') return true;", [T]),
 ('stop: a stop Kalshi refused is not closed at once', G, "      closeNow(ticker, 'stop-refused');" + NL, "", [T]),
 # ---- decision 51's 134a: a stop Kalshi refuses is sent again, up to STOP_SET_TRIES, STOP_SET_GAP_MS apart
 ('again: a stop Kalshi refused is not sent again', G, "      if (out.kind !== 'refused' || out.status === 0 || FINAL_STOP_REFUSALS.has(out.code) || tries >= STOP_SET_TRIES) break;", "      break;", [T]),
 ("again: the client's own refusal is sent again", G, "      if (out.kind !== 'refused' || out.status === 0 || FINAL_STOP_REFUSALS.has(out.code) || tries >= STOP_SET_TRIES) break;", "      if (out.kind !== 'refused' || FINAL_STOP_REFUSALS.has(out.code) || tries >= STOP_SET_TRIES) break;", [T]),
 ('again: an unknown outcome is sent again', G, "      if (out.kind !== 'refused' || out.status === 0 || FINAL_STOP_REFUSALS.has(out.code) || tries >= STOP_SET_TRIES) break;", "      if (out.kind === 'set' || out.status === 0 || FINAL_STOP_REFUSALS.has(out.code) || tries >= STOP_SET_TRIES) break;", [T]),
 ('again: a refusal a resend cannot clear is sent again', G, "      if (out.kind !== 'refused' || out.status === 0 || FINAL_STOP_REFUSALS.has(out.code) || tries >= STOP_SET_TRIES) break;", "      if (out.kind !== 'refused' || out.status === 0 || tries >= STOP_SET_TRIES) break;", [T]),
 ('again: a stop past liquidation is sent again', G, "'take_profit_already_breached', 'stop_loss_past_liquidation']);", "'take_profit_already_breached']);", [T]),
 ('again: a breached stop-loss is sent again', G, "new Set(['stop_loss_already_breached', 'take_profit_already_breached',", "new Set(['take_profit_already_breached',", [T]),
 ('again: a breached take-profit is sent again', G, "new Set(['stop_loss_already_breached', 'take_profit_already_breached', 'stop_loss_past_liquidation']);", "new Set(['stop_loss_already_breached', 'stop_loss_past_liquidation']);", [T]),
 ('again: one try fewer', G, "      if (out.kind !== 'refused' || out.status === 0 || FINAL_STOP_REFUSALS.has(out.code) || tries >= STOP_SET_TRIES) break;", "      if (out.kind !== 'refused' || out.status === 0 || FINAL_STOP_REFUSALS.has(out.code) || tries >= STOP_SET_TRIES - 1) break;", [T]),
 ('again: no gap before the next try', G, "      await sleep(STOP_SET_GAP_MS);" + NL, "", [T]),
 ('again: a stop of the gateway during the gap still sends', G, "      await sleep(STOP_SET_GAP_MS);" + NL + "      if (stopped) return;" + NL, "      await sleep(STOP_SET_GAP_MS);" + NL, [T]),
 ('again: the alarm is told at each refusal', G, "      log('perps gateway: Kalshi refused the stop; it is sent again');", "      noteAlarm();" + NL + "      log('perps gateway: Kalshi refused the stop; it is sent again');", [T]),
 ('again: 4 tries', G, "export const STOP_SET_TRIES = 5;", "export const STOP_SET_TRIES = 4;", [T]),
 ('again: 500 ms apart', G, "export const STOP_SET_GAP_MS = 250;", "export const STOP_SET_GAP_MS = 500;", [T]),
 ('stop: a stop never confirmed is not closed at once', G, "      log('perps gateway: the stop could not be confirmed active');" + NL + "      closeNow(ticker, 'stop-unconfirmed');" + NL, "      log('perps gateway: the stop could not be confirmed active');" + NL, [T]),
 # ---- one stop per market, and later fills (the owner's 86a and 85a)
 ("market: a later entry's stop doesn't become the market's", G, "    else {" + NL + "      m.stop = intent.stop;", "    else {" + NL + "      void m;", [T]),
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
 ('reopen: a reopened position is only re-checked', G, "const runMode = mode !== 'set' && m.reopened ? 'set' : mode;", "const runMode = mode;", [T]),
 ('found: an entry found after its lookups gave up stays ended', G, "      if (e.givenUp) {" + NL + "        e.givenUp = false;" + NL + "        e.ended = false;" + NL + "      }" + NL, "", [T]),
 ('found: an entry known only from the feed is not cancelled', G, "(e.restingKnown && e.resting <= 0)) return Promise.resolve();", "e.resting <= 0) return Promise.resolve();", [T]),
 # ---- a close under way (decision 45)
 ('closing: an entry goes while a close runs in its market', G, "    if (closingIn(given.ticker)) return refuse('closing');" + NL, "", [T]),
 ("closing: the create's last look ignores a close", G, " && !closingIn(ticker) && groupNow() === group", " && groupNow() === group", [T]),
 ("closing: a close's cancels skip the market's resting entries", G, "        await Promise.all(mine.filter((x) => x.orderId !== undefined).map((x) => cancelEntry(x, 'closing').catch(() => undefined)));" + NL, "", [T]),
 ('add: a take-profit-only bracket counts as a stop', G, " && (t.kind === 'trailing' || t.stopLossPrice !== undefined)", "", [T]),
 ("hint: a fill in any subaccount counts as the app's", G, "m.placeHint = fill.subaccount === m.account ? 'in' : 'outside';", "m.placeHint = 'in';", [T]),
 # ---- the position in the app's subaccount (decision 50's 120a)
 ('subaccount: a position in any subaccount confirms it', G, "if (read.some((p) => p.ticker === ticker && p.position !== 0 && p.subaccount === account)) return 'yes';", "if (read.some((p) => p.ticker === ticker && p.position !== 0)) return 'yes';", [T]),
 ('subaccount: a flat position confirms it', G, "if (read.some((p) => p.ticker === ticker && p.position !== 0 && p.subaccount === account)) return 'yes';", "if (read.some((p) => p.ticker === ticker && p.subaccount === account)) return 'yes';", [T]),
 ('subaccount: a position not confirmed there is not closed', G, "    if (there === 'unknown') log(\"perps gateway: the position could not be confirmed in the app's subaccount\");" + NL + "    goOutside();", "    if (there === 'unknown') log(\"perps gateway: the position could not be confirmed in the app's subaccount\");", [T]),
 ("subaccount: the feed's word during the confirm reads is ignored", G, "      if (hinted !== undefined && hint !== undefined) {" + NL + "        hinted.placeHint = undefined;" + NL + "        return hint === 'in' ? 'yes' : 'outside';" + NL + "      }" + NL, "", [T]),
 ("subaccount: the feed's outside word during the confirm reads confirms it", G, "        return hint === 'in' ? 'yes' : 'outside';", "        return 'yes';", [T]),
 ("hint: a fill in the entry's subaccount, not the market's, counts", G, "m.placeHint = fill.subaccount === m.account ? 'in' : 'outside';", "m.placeHint = fill.subaccount === e.account ? 'in' : 'outside';", [T]),
 ('subaccount: the hint in still reads the positions', G, "const there = hint === 'in' ? 'yes' : await confirmInSubaccount(ticker, CONFIRM_TRIES);", "const there = await confirmInSubaccount(ticker, CONFIRM_TRIES);", [T]),
 ('subaccount: an entry goes with no subaccount', G, "    if (subNow() === undefined) return 'no-subaccount';" + NL, "", [T]),
 ('subaccount: 0 or 64 counts as the app\'s subaccount', G, "      return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 63 ? n : undefined;", "      return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 4095 ? n : undefined;", [T]),
 ('subaccount: the create names none', G, "      orderGroupId: group," + NL + "      subaccount: account," + NL, "      orderGroupId: group," + NL, [T]),
 ('subaccount: the stop is set in the primary', G, "setCrossExitTrigger(stopRequest(ticker, stop), { subaccount: m.account })", "setCrossExitTrigger(stopRequest(ticker, stop), { subaccount: 0 })", [T]),
 ("subaccount: the stop is set in the app's subaccount now, not the entries'", G, "setCrossExitTrigger(stopRequest(ticker, stop), { subaccount: m.account })", "setCrossExitTrigger(stopRequest(ticker, stop), { subaccount: subNow() ?? m.account })", [T]),
 ('subaccount: the confirm read asks the primary', G, "getCrossExitTriggers(ticker, { subaccount: account }, stop.kind)", "getCrossExitTriggers(ticker, { subaccount: 0 }, stop.kind)", [T]),
 ("subaccount: the add's read asks the primary", G, "o.orders.getCrossExitTriggers(ticker, { subaccount: account }), READ_DEADLINE_MS)", "o.orders.getCrossExitTriggers(ticker, { subaccount: 0 }), READ_DEADLINE_MS)", [T]),
 ('subaccount: the cancel goes to the primary', G, "o.orders.cancel(orderId, { priority: 'cancel', subaccount: e.account })", "o.orders.cancel(orderId, { priority: 'cancel' })", [T]),
 ("subaccount: a later entry doesn't move the market's subaccount", G, "      m.account = account;" + NL, "", [T]),
 ('subaccount: a change during the reads goes on', G, "(closingIn(ticker) ? 'closing' : subNow() !== account ? 'no-subaccount' : undefined)", "(closingIn(ticker) ? 'closing' : undefined)", [T]),
 ('subaccount: the last look ignores a changed subaccount', G, " && subNow() === account && fillEpoch === epoch,", " && fillEpoch === epoch,", [T]),
 ("own: an outside subaccount the feed named counts as the app's own", G, "const ownAccountOf = (m: MarketStop): number => m.account;", "const ownAccountOf = (m: MarketStop): number => m.subaccount ?? m.account;", [T]),
 ('own: a system fill naming no subaccount sets the stop', G, "fill.orderSource === 'system' && ownAccount && w.stop !== undefined) {", "fill.orderSource === 'system' && (ownAccount || fill.subaccount === undefined) && w.stop !== undefined) {", [T]),
 # ---- a trailing stop, until step 8 (decision 50's 119a)
 ('trailing: a trailing stop is sent', G, "    if (typeof given.stop === 'object' && given.stop !== null && given.stop.kind === 'trailing') return refuse('trailing-stop');" + NL, "", [T]),
 # ---- a fill outside the app's subaccount (decision 50's 120a)
 ('outside: an outside fill sets the stop', G, "    if (hint === 'outside') {" + NL + "      goOutside();" + NL + "      return;" + NL + "    }" + NL, "", [T]),
 ('outside: a run queued meanwhile sets the stop again', G, "    const goOutside = (): void => {" + NL + "      m.again = undefined;", "    const goOutside = (): void => {" + NL + "      void m.again;", [T]),
 ('outside: no alert', G, "    quietly(() => o.alert('outside-subaccount'), 'perps gateway: the alert could not be raised');" + NL, "", [T]),
 ('outside: no close', G, "    closeNow(ticker, 'outside-subaccount');" + NL + "  };", "  };", [T]),
 # ---- what the app put outside its subaccount (the owner's 130a)
 ('outsidenet: an outside fill adds nothing', G, "if (at !== e.account) m.outsideNet.set(at, (m.outsideNet.get(at) ?? 0) + (e.intent.side === 'bid' ? fill.count : -fill.count));", "void at;", [T]),
 ("outsidenet: an ask's fill adds", G, "(m.outsideNet.get(at) ?? 0) + (e.intent.side === 'bid' ? fill.count : -fill.count)", "(m.outsideNet.get(at) ?? 0) + fill.count", [T]),
 ('outsidenet: fills outside replace, not add', G, "(m.outsideNet.get(at) ?? 0) + (e.intent.side === 'bid' ? fill.count : -fill.count)", "(e.intent.side === 'bid' ? fill.count : -fill.count)", [T]),
 ("outsidenet: a fill in the app's own subaccount adds", G, "if (at !== e.account) m.outsideNet.set(", "if (at !== -1) m.outsideNet.set(", [T]),
 ("outsidenet: a close's fill takes nothing back", G, "            cm.outsideNet.set(at, net > 0 ? Math.max(0, net - fill.count) : Math.min(0, net + fill.count));", "            void net;", [T]),
 ("outsidenet: a close's fill passes 0", G, "net > 0 ? Math.max(0, net - fill.count) : Math.min(0, net + fill.count)", "net > 0 ? net - fill.count : net + fill.count", [T]),
 ('outsidenet: a flat subaccount keeps its net', G, "          if (closed !== undefined && typeof fill.subaccount === 'number') closed.outsideNet.delete(fill.subaccount);" + NL, "", [T]),
 ('outsidenet: the closer is told nothing', G, "      return markets.get(ticker)?.outsideNet.get(subaccount) ?? 0;", "      return 0;", [T]),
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
 # ---- decision 52's 144a and 150a: after a press, and a refusal passed on
 ('press: a press reads no stop', G, "      for (const ticker of held) requestStop(ticker, 'press');", "      void held;", [T]),
 ("press: a press's check sets without reading", G, "      if (runMode !== 'set') {" + NL + "        if (await stopActive(ticker, stop, 1)) return;", "      if (runMode === 'recheck') {" + NL + "        if (await stopActive(ticker, stop, 1)) return;", [T]),
 ("press: a press's line says a later fill", G, "          runMode === 'press'" + NL + "            ? \"perps gateway: the market's stop isn't active after a press; setting it again\"", "          false" + NL + "            ? \"perps gateway: the market's stop isn't active after a press; setting it again\"", [T]),
 ('press: after stop() a press still reads', G, "    afterPress(open) {" + NL + "      if (stopped) return [];", "    afterPress(open) {", [T]),
 ('refused: the code is never passed on', G, "        quietly(() => o.onRefused?.(code), 'perps gateway: a refusal could not be passed on');", "        void code;", [T]),
 ("press: Kalshi's open markets are ignored", G, "      const tickers = open ?? ", "      const tickers = undefined ?? ", [T]),
 ('press: a market it holds no stop for is read', G, "      const held = tickers.filter(holds);", "      const held = tickers;", [T]),
 ('press: no market is answered unheld', G, "      return tickers.filter((t) => !holds(t));", "      return [];", [T]),
 # ---- decision 52's 155a
 ('stopback: the stop is never given back', G, "      m.stop = e.stopBefore;" + NL, "", [T]),
 ('stopback: a filled entry gives it back', G, "    if (e.filled === 0 && m !== undefined && m.stop === e.intent.stop) {", "    if (m !== undefined && m.stop === e.intent.stop) {", [T]),
 ("stopback: a later entry's stop is undone", G, " && m !== undefined && m.stop === e.intent.stop) {", " && m !== undefined) {", [T]),
 ('stopback: the stop before is never kept', G, "      stopBefore: markets.get(ticker)?.stop,", "      stopBefore: undefined,", [T]),
 # ---- decision 52's 157a
 ('nostop: a first entry keeps its stop when it ends unfilled', G, "    if (e.filled === 0 && m !== undefined && m.stop === e.intent.stop) {", "    if (e.filled === 0 && e.stopBefore !== undefined && m !== undefined && m.stop === e.intent.stop) {", [T]),
 ('nostop: a market with no stop counts as held at a press', G, "      const holds = (t: string): boolean => markets.get(t)?.stop !== undefined;", "      const holds = (t: string): boolean => markets.has(t);", [T]),
 ('nostop: a run with no stop goes on', G, "    if (stop === undefined) {" + NL + "      log('perps gateway: the app holds no stop for the market; none is set');", "    if (false as boolean) {" + NL + "      log('perps gateway: the app holds no stop for the market; none is set');", [T]),
 ('nostop: a system fill runs a set with no stop', G, " && ownAccount && w.stop !== undefined) {", " && ownAccount) {", [T]),
 # ---- decision 52's 158a
 ('takeback: a give-back is never marked', G, "      e.gaveBack = true;" + NL, "", [T]),
 ('takeback: a late fill never takes its own stop back', G, "      m.stop = e.intent.stop;" + NL + "      log(\"perps gateway: an entry that had ended filled", "      log(\"perps gateway: an entry that had ended filled", [T]),
 ("takeback: a later entry's stop is taken over", G, " && m !== undefined && m.stop === e.stopBefore) {", " && m !== undefined) {", [T]),
]

GROUPS = {
    'nostop': "an entry that ends with nothing filled where the app held no stop leaves it none: a press's end and a system fill set nothing (decision 52's 157a)",
    'takeback': "an entry found filled after it gave its stop back takes its own again, unless a later entry set another (decision 52's 158a)",
    'stopback': "an entry that ends with nothing filled gives the market back its stop, unless a later entry set another (decision 52's 155a)",
    'press': "when a press ends each open position's stop is read, and set again unless active as sent (decision 52's 144a)",
    'refused': "an entry Kalshi refused passes its code on, never the client's own (decision 52's 150a)",
    'where': "where an app entry's fill landed, in fixed words, never a number or Kalshi's text (115b)",
    'check': 'the checks before the reads fail closed: the environment, a press, the lock, the margin group, the feed for a resting entry',
    'add': 'an add goes only while the position\'s stop is active',
    'limits': 'the limits\' refusal stops the entry',
    'again': 'the checks are looked at again before the send',
    'create': "the create's request and its last look (decision 44)",
    'turn': 'one intent at a time',
    'alarm': 'a refusal Kalshi gave counts toward the shared error alarm',
    'stop': 'the stop at the first fill: set, counted only when active and as sent, a refused or unconfirmed one closed at once (decision 33)',
    'again': "a stop Kalshi refuses is sent again, up to 5 tries 250 ms apart, the alarm told once when all are refused; never the client's own refusal or an unknown outcome (decision 51's 134a)",
    'market': "one stop per market: the latest entry's (86a)",
    'later': "a later fill re-checks the market's stop, and sets it again unless it is active as sent (85a)",
    'closed': "a position that closes cancels the app's resting entries in its market (85a)",
    'settling': "no entry while a stop is being set, an entry looked up or one found unread, and the app's own resting entries count by order ID",
    'wait': "after the app's own fill, no entry until a positions read shows it, for at most 30 s (87a)",
    'reopen': "a position that reopens after closing gets its stop set, not re-checked",
    'found': "an entry of unknown outcome found late is protected and can be cancelled",
    'hint': "the feed's subaccount confirms the position in the app's subaccount, or not, once (decision 50's 120a)",
    'known': 'one known position per market: the judged read plus every fill of the app\'s own (87a)',
    'account': "only a fill in the app's own subaccount moves the wait",
    'system': "a system fill leaving the app's position open sets the stop again",
    'outside': "a fill outside the app's subaccount sets no stop: the alert and a close at once (decision 50's 120a)",
    'subaccount': "the app's subaccount: none refuses, and the create, the stop, its reads and the cancels name the entry's (decisions 49 and 50)",
    'trailing': 'a trailing stop is refused until step 8: the cross stop is a bracket (119a)',
    'outsidenet': "what the app's own fills put outside its subaccount, less its closes' fills there: the outside close's cap (130a)",
    'blind': 'a feed drop makes each market\'s next fill set its stop',
    'notfound': 'an order Kalshi answers "not found" is looked up by its client order ID, and dropped after LOOKUP_TRIES',
    'givenup': 'an entry whose lookups gave up is marked when its position closes',
    'topup': "the app's own resting order is counted once",
    'stopped': 'no read after stop()',
    'closing': 'a close under way refuses entries in its market, and its cancels come first (decisions 37 and 45)',
    'own': "the known position counts the app's own positions only: those in its subaccount, or where the feed named its fills",
    'closefill': "a close's fills move the known position toward 0, once (93a)",
    'watch': 'a resting entry is read as the feed\'s backstop (decision 44)',
    'feed': 'the feed dropping cancels the resting entries (decision 44)',
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
