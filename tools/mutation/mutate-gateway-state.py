"""Mutation checks for the gateway's state checks and the clock offset, a guarded path (the clock offset and the gateway's checks): each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/kalshi/clock-offset.ts (the whole module; test: clock-offset.test.ts) and, in packages/core/src/gateway/gateway.ts, step 9c-i's
checks: `CLOCK_LIMIT_MS`, `PORTFOLIO_MAX_AGE_MS`, `clockOffset`, `clockNow`, `settled`, checks 5 to 7 in `checkAndCommit` (the exchange status, the netting
read started alongside it and the clock, after the group check), the market's shard check after `market-not-active`, and the two judgements in
`exposureCheck` (`netting-new-event`, judged per shard, and `portfolio-stale`; tests: gateway-state.test.ts, and gateway-exposure-count.test.ts for the
two judgements). The rest of `checkAndCommit` is mutate-gateway-checks.py's and the rest of `exposureCheck` is mutate-gateway-exposure.py's. The rules
are clock-offset.ts's header, gateway.ts's header (checks 5 to 7), docs/order-entry.md "Kalshi's errors and the clock" and KaDesk's decisions 38 point 2 and 40.
What the entries aim at:
- the sample: Kalshi's time as the middle of the second its header names (+500 ms), less the PC's time at the middle of the request, and the sign;
- each reason a sample is dropped (a header that isn't in the HTTP date form (`HTTP_DATE`: the check, `GMT` optional, no end anchor, the weekday
  optional), a header that can't be read, times that aren't numbers, a round trip that is negative or too long) and the edges of the round trip (`<`
  against `<=`, `>` against `>=`), the limit's value (`MAX_ROUND_TRIP_MS`, 2 s: tried at 5 s and 1 s);
- the window (`SAMPLES`, the oldest dropped) and the median: sorted by value, the odd and the even cases, nothing known before the first sample;
- `kalshiNow`: the offset added, nothing known without one;
- `signNow` (step 9c-i, second part): Kalshi's time by the offset, falling back to the PC's before the first sample (never the PC's always, never none);
- `onMove` and `tell`: the listener is told at registration (when an offset is already known) and when the offset is first measured, then only when it has
  moved by `REPORT_STEP_MS` (the edge `<` against `<=`, the step at 0 and at 1000), what was last told is kept (and reset by a new listener), a new sample
  tells, and a listener that throws is swallowed (so `observe` never throws);
- `measuring`: the times taken around the request, the header's name, a throw ignored, the answer passed on unchanged, any status; a cached answer
  (an `Age` above 0, an `X-Cache` that says a hit) skipped before it is observed: each test dropped, an `Age` of 0 taken as cached, `hit` matched
  case-sensitively, the skip made after observing;
- the two constants' values;
- the status check: the read and its deadline, a read that fails or times out refused, the two flags fail-closed (`!== true`), the reasons;
- the netting read (check 6): asked for the trading account (step 12b: `o.netting(account)`, not the primary account's and not another's; gateway-account.test.ts), started before the status read (not after it), `settled`'s two arms (a timeout and a rejection give undefined, which
  counts as on; a rejection never escapes), the judgement for the market's shard (`forShard`: its entries and those with no shard only; `forShard ===
  undefined ||`, `forShard.length === 0 ||`, `.some(enabled !== false)` against `=== true` and `every`), the judgement (`nettingOn && !eventHeld`), what
  counts as a held event (the markets or the events list), its place after the reads (after `positions-behind` and the orders lists; moved before either is an entry);
- the clock check: not measured, the absolute offset, the edge, a value that isn't a finite number or a read that throws;
- the market's shard check (`status.shards.length > 0`, the market's shard listed exactly once, `exchangeIndexGiven`): the guard, `!== 1` against `< 1`
  and `> 1`, each flag of `own[0]` fail-closed, the place after `market-not-active`;
- `portfolio-stale`: the comparison and its edge, no clock reading refused, a throw or a value that isn't finite, its place among the verdicts;
- the order of the checks (the pauses and the clock between the order group and the live-feed guard, whose private half is now the call of the helper
  `privateFeedGuard`: the entries move the pauses and the clock after that call, and the book's guard that follows it is mutate-gateway-book.py's).

Not entries, on purpose (no test could see a difference, or each of two guards covers the other):
- `typeof date !== 'string' ||` in `observe`: `HTTP_DATE.test` turns null and undefined into 'null' and 'undefined', which the pattern refuses anyway;
- `own[0]?.` as `own[0].` in the shard check: `own` holds exactly one entry by then;
- `v === TIMED_OUT ? undefined : v` as `v` in `settled`: a timeout gives the `TIMED_OUT` symbol, which is not a list either, so `forShard` is undefined;
- `Number.isFinite(kalshiMs)` as `!Number.isNaN(kalshiMs)`: `Date.parse` gives a time or NaN, never an infinity;
- the median's sort the other way (`b - a`): the middle value and the mean of the two middle ones are the same either way;
- `?? 0` on the two middle samples of an even list: the list holds at least two, so neither is undefined (it only satisfies the compiler);
- `this.listener === undefined` in `tell`: a call of an undefined listener throws inside the `try` and is swallowed, and `onMove` starts `told` again;
- `?? null` and each `?.` in `measuring`: they sit inside the `try`, where a throw gives no sample, and `observe` drops an undefined header too;
- `status === TIMED_OUT ||` and `typeof status !== 'object' ||` in check 5: a symbol, a number or a string has no `shards` list, so the `Array.isArray`
  test refuses it (the null test and the `shards` test are entries);
- `typeof v === 'number' &&` in `clockOffset` and `clockNow`: `Number.isFinite` does not convert, so it is false for anything but a finite number (the
  `Number.isFinite` tests are entries);
- `|| positionsRead === undefined` in the positions test: `positions` is undefined whenever `positionsRead` is, so the first test refuses already.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.

Cut to the money path by Kenning's decision 22: 8 entries, one per rule that guards money; Kenning's decision 55 cut one (to hold the 300-entry cap): 'netting: the judgement is not made', the removal of the refusal, kept by 'netting: a read that fails counts as off' (the test that catches the weakened form expects the refusal, and fails on the removal too).
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
G = 'packages/core/src/gateway/gateway.ts'
TS = 'packages/core/src/gateway/gateway-state.test.ts'
TX = 'packages/core/src/gateway/gateway-exposure-count.test.ts'


def L(*lines):
    """The lines joined with a line break."""
    return NL.join(lines)


NET_ENTRIES = "    const entries = await nettingRead;"
FOR_SHARD = "    const forShard = Array.isArray(entries) ? entries.filter((e) => e.exchangeIndex === shardIndex || e.exchangeIndex === null) : undefined;"
NETTING_ON = "    const nettingOn = forShard === undefined || forShard.length === 0 || forShard.some((e) => e.enabled !== false);"
EVENT_HELD = "    const eventHeld = positionsRead.markets.length > 0 || (Array.isArray(positionsRead.events) && positionsRead.events.length > 0);"
AGE_TEST = "(typeof age === 'string' && age.trim() !== '' && age.trim() !== '0')"
CACHE_TEST = "(typeof cache === 'string' && /hit/i.test(cache))"

M = [
 # ---- gateway.ts: check 5, the exchange status
 ('status: a read that rejects is taken as open', G, "    } catch {\n      return { refused: 'status-unreadable' };", "    } catch {\n      status = { exchangeActive: true, tradingActive: true, shards: [] };", [TS]),
 ('status: an exchange flag that isn\'t a boolean is taken as open', G, "status.exchangeActive !== true", "status.exchangeActive === false", [TS]),
 ('status: the trading flag is not checked', G, "    if (status.tradingActive !== true) return { refused: 'trading-paused' };\n", "", [TS]),
 # ---- gateway.ts: check 6, the netting setting, and its judgement in the exposure check
 ('netting: a read that fails counts as off', G, NETTING_ON, "    const nettingOn = forShard !== undefined && (forShard.length === 0 || forShard.some((e) => e.enabled !== false));", [TS, TX]),
 # ---- gateway.ts: check 7, the clock
 ('clock: an offset not measured is not refused', G, "    if (offset === undefined) return { refused: 'clock-unknown' };\n", "", [TS]),
 # ---- gateway.ts: the shard check, after market-not-active
 ('shard: a market whose shard is not listed goes on', G, "own.length !== 1", "own.length > 1", [TS]),
 # ---- gateway.ts: portfolio-stale, in the exposure check
 ('stale: the age is not checked', G, "    if (kalshiNow === undefined || kalshiNow - asOfMs > PORTFOLIO_MAX_AGE_MS) return { refused: 'portfolio-stale' };", "    void kalshiNow;", [TS, TX]),
]

GROUPS = {
    'status': 'check 5: the exchange status read fresh, a read that fails refused, the two flags fail-closed, the reasons',
    'netting': 'check 6: the entries read alongside the status (started before it, never rejecting; a failure counts as on, only false is off), judged against the event held after the reads',
    'clock': 'check 7: the offset not measured, the absolute offset and its edge, a value that is not finite, a read that throws',
    'shard': "the market's own shard after market-not-active: the shards.length > 0 guard, the index given, listed exactly once, the two flags of its entry fail-closed, its place",
    'stale': "portfolio-stale: Kalshi's portfolio no more than 30 s behind Kalshi's clock, the clock reading, its place among the verdicts",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
