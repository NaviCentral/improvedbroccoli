"""Mutation checks for the gateway's error alarm and its trading lock, a guarded path (the order gateway's stops): each entry changes one thing, and the named tests must then fail.

Step 13b: the $30 cash ceiling and the balance's age look are gone (KaDesk\'s decision 60), and so are their entries.
`place` looks at the stopping state (a press of the kill switch under way; decisions 41 and 43: it replaced the latch), the alarm and the lock twice with the same lines,
so the entries that aim at one of the two use `nth` and `chain` (a change of the nth of two places, and several changes in a row), which keeps the passages free of the
comments between the lines.

Covers packages/core/src/gateway/error-alarm.ts (the whole module; test: error-alarm.test.ts) and, in packages/core/src/gateway/gateway.ts, step 9c-iii's
code: `lockSet` and check 3 (the trading lock, below), the alarm (`monoNow`, `alarm`, `alarmWasOn`,
`noteFailure`, `alarmOn`: its on and off lines), the alarm's place after the stopping state and again before the commit,
the alarm in `mayStillSend`, and the two places a failed request is noted (`createFailed` after the send, `cancelFailed` after a cancel)
(tests: gateway-alarm.test.ts for the alarm, gateway-cap-production.test.ts for the injected clock in a production gateway). The trading
lock is check 3 (`lockSet`, the look after the alarm, the look again before the commit, and `(close || !lockSet())` in `mayStillSend`; test: gateway-lock.test.ts);
since decision 43's 65a the three let an immediate close through (`kind !== 'close' &&` at the two looks, `close ||` in `mayStillSend`), and a take, a move and a
Close's resting put-back are still refused. The rest of
`place` is mutate-gateway-checks.py's and mutate-gateway-state.py's. The rules are error-alarm.ts's header, gateway.ts's header (checks 1 to 3),
docs/order-entry.md ("Kalshi's errors and the clock") and KaDesk's decisions 21 point 4 and 43 points 2 to 4.
What the entries aim at:
- the trading lock: `lockSet` (a plain `!== false`: `=== true` lets an answer that is not told through, `=== false` turns it round; a throw counted as not set;
  never or always set), check 3 (removed; made before the stopping state, before the alarm, after the group, or after the first read; its reason: stopping, no-order-group
  or error-alarm), the look right before the commit (removed; before the stopping state, before the alarm, after the group; its reason), and `!lockSet()` in
  `mayStillSend` (dropped, inverted). The alarm's entries below keep the lock where it stands, so they move only what they name;
- the close's exemption (decision 43's 65a): dropped at check 3, at the look before the commit and in `mayStillSend` (each refuses or withdraws a close while locked),
  and widened to a take at all three (a take while locked goes);
- the alarm's values (`ALARM_FAILURES`, 5: tried at 4 and 6; `ALARM_WINDOW_MS`, 60 s: tried at 30 s and 120 s);
- which outcomes are failed requests, for a create and for a cancel: unknown counted, status 0 (nothing was sent) not counted, any other refusal counted
  (a refusal of status 500 and over, or of status 0 only, is not all of them), a placed or canceled order not counted, and a cancel's `not-found` not counted;
- `note`: the time pushed, the latest five kept (4, 6, none dropped, the newest dropped instead of the oldest, the time put at the front), a time that is
  not a finite number never kept (the test dropped, inverted, or only NaN refused);
- `on`: `>=` against `>` at the count, `<` against `<=` at the window, the oldest of the five (not the newest), the age's sign, the count and the window
  each dropped or joined with `||`, always on and always off, the clock not read, a clock that is not a finite number counted as on (the test dropped,
  the answer turned round, inverted, or only NaN);
- the gateway's hooks: a failure noted after a create and after a cancel, only a failure noted (every outcome noted, only unknown noted, a refusal before
  sending noted, a cancel's `not-found` noted), the alarm's `note` called, the injected clock used, a clock that throws (at a failure: swallowed; at a look: counted as on),
  the on line said once as the alarm turns on and the off line once as it is found off (every time, or never), the state cleared when it goes off, and the
  on line judged from `before = alarm.on()` before the note (dropped, taken after the note, always off or on, or the remembered state);
- the alarm's place in `place`: after the stopping state and before the group, again after the stopping state before the group's second look (each removed, each before the
  stopping state, the first one after the group, each giving the stopping reason), and cancels still going while the alarm is on (a cancel refused);
- the alarm in `mayStillSend` (right before the create is signed): dropped, inverted.

Not entries, on purpose (no test could see a difference, or each of two guards covers the other):
- `o.alarmNow ?? ((): number => performance.now())` with `Date.now` in place of `performance.now`: both clocks read the same time under any test, and the tests give the
  alarm their own clock (`alarmNow`), whose being used is an entry;
- `oldest !== undefined &&` in `on`: with `ALARM_FAILURES` times kept the first is always there (the count test is an entry);
- `cancelFailed(outcome)` as `createFailed(outcome)` in `cancel`: the two functions give the same answer for a cancel's outcomes.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.

Cut to the money path by Kenning's decision 22: 8 entries, one per rule that guards money. Decision 43 (the latch removed; its 65a: the trading lock lets an immediate
close through) re-anchored the lock's three entries on the lines as they stand and added four: the close's exemption dropped at each of the three looks, and widened to
a take: 12 entries.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
EA = 'packages/core/src/gateway/error-alarm.ts'
G = 'packages/core/src/gateway/gateway.ts'
TE = 'packages/core/src/gateway/error-alarm.test.ts'
TA = 'packages/core/src/gateway/gateway-alarm.test.ts'
TL = 'packages/core/src/gateway/gateway-lock.test.ts'


def L(*lines):
    """The lines joined with a line break."""
    return NL.join(lines)


def nth(old, new, n, total=2):
    """A change of the `n`th of `total` places that `old` is found (the first and the second look of `place` have the same lines); stops if it is found any other number of times."""
    def f(text):
        c = text.count(old)
        if c != total:
            raise ValueError(f'pattern found {c} times, not {total}: {old[:60]!r}')
        i = -1
        for _ in range(n):
            i = text.index(old, i + 1)
        return text[:i] + new + text[i + len(old):]
    return f


def chain(*fs):
    """Several changes in a row, each made to the text the one before it left."""
    def f(text):
        for g in fs:
            text = g(text)
        return text
    return f


# ---- error-alarm.ts

# ---- gateway.ts: the alarm's state and its lines
ON_CATCH = L("    } catch {", "      return true;", "    }", "    if (ownAlarm && alarmWasOn && !on) {")

# ---- gateway.ts: the alarm's places in `place`
ALARM = "    if (kind !== 'close' && alarmOn()) return { refused: 'error-alarm' };"
# decision 47: an immediate close goes through the alarm, as through the lock
ALARM_ALL = "    if (alarmOn()) return { refused: 'error-alarm' };"
MAY_ALARM = "          (close || !alarmOn()) &&" + NL
# step 9e-i: the group's looks have a branch for an immediate close; these aim at the passage after the whole look (the first look's refusal sits in an else)
# decision 43's 65a: both looks let an immediate close through; a take, a move and a Close's resting put-back are refused
LOCK = "    if (kind !== 'close' && lockSet()) return { refused: 'locked' };"
LOCK_ALL = "    if (lockSet()) return { refused: 'locked' };"  # the exemption dropped: a close while locked refused
LOCK_TAKE = "    if (kind !== 'close' && kind !== 'take' && lockSet()) return { refused: 'locked' };"  # the exemption widened to a take
# `place` looks at the stopping state, the alarm and the lock twice with the same lines (the first look and the one right before the commit): `nth(..., 1)` and `nth(..., 2)` aim at one of them
# `mayStillSend` in `sendOnce` is a multi-line arrow now (step 9e-i): each entry aims at the line of its own check (`close` is `kind === 'close'` there)
MAY_LOCK = "          (close || !lockSet()) &&" + NL
MAY_LOCK_ALL = "          !lockSet() &&" + NL  # the exemption dropped: a close withdrawn while locked
MAY_LOCK_TAKE = "          (close || kind === 'take' || !lockSet()) &&" + NL  # the exemption widened to a take
LOCK_SET = "      return o.tradingLocked() !== false;"
LOCK_SET_CATCH = L(LOCK_SET, "    } catch {", "      return true;")

M = [
 # ---- error-alarm.ts: the values

 # ---- error-alarm.ts: which outcomes are failed requests

 # ---- error-alarm.ts: note
 # survivor? a clock that gives a different time at each read is needed to tell the time tested from the time kept

 # ---- error-alarm.ts: on
 ('on: 5 failures are not enough', EA, "this.times.length >= ALARM_FAILURES", "this.times.length > ALARM_FAILURES", [TE, TA]),

 # ---- gateway.ts: the alarm's hooks, a failed request noted
 ('hooks: a clock that throws at a look counts as off', G, ON_CATCH, ON_CATCH.replace("return true;", "return false;"), [TA]),

 # ---- gateway.ts: the on line and the off line

 # ---- gateway.ts: the alarm in `place`
 ('place: the alarm is not looked at after the stopping state', G, None, nth(ALARM + NL, "", 1), [TA]),

 # ---- gateway.ts: the alarm when the send is about to be signed

 # ---- gateway.ts: no cash ceiling (KaDesk's decision 60): a production gateway with a large balance is placed, nothing reads a balance or a balance's age
 # (no entries: the ceiling's code is gone; gateway-cap-production.test.ts's tests of its absence stand for it)

 # ---- gateway.ts: the trading lock (check 3), step 9c-iii
 ('lock: only a plain true counts as locked (an answer that is not told is not)', G, LOCK_SET, "      return o.tradingLocked() === true;", [TL]),
 ('lock: a lock that throws counts as not set', G, LOCK_SET_CATCH, LOCK_SET_CATCH.replace("return true;", "return false;"), [TL]),
 ('lock: check 3 is removed', G, None, nth(LOCK + NL, "", 1), [TL]),
 ('lock: the look before the commit is removed', G, None, nth(LOCK + NL, "", 2), [TL]),
 ('lock: the lock is not asked right before the create is signed', G, MAY_LOCK, "", [TL]),
 # decision 43's 65a: only an immediate close goes while the lock is set (gateway-lock.test.ts: "what the lock lets through", and each look's 65a test)
 ('lock: check 3 refuses an immediate close too', G, None, nth(LOCK + NL, LOCK_ALL + NL, 1), [TL]),
 ('lock: the look before the commit refuses an immediate close too', G, None, nth(LOCK + NL, LOCK_ALL + NL, 2), [TL]),
 ('lock: the signing withdraws an immediate close too', G, MAY_LOCK, MAY_LOCK_ALL, [TL]),
 # a take let through at all three looks, as a close is ("locked, a take is refused locked; unlocked, the same take goes")
 ('lock: a take goes while locked, as a close does', G, None, chain(nth(LOCK + NL, LOCK_TAKE + NL, 1), nth(LOCK + NL, LOCK_TAKE + NL, 1, total=1), sub((MAY_LOCK, MAY_LOCK_TAKE))), [TL]),
 # ---- the alarm shared with the perps gateway (decision 44's 82a; decision 46)
 ('shared: an alarm given is ignored', G, "  const alarm = o.alarm ?? new ErrorAlarm(monoNow);", "  const alarm = new ErrorAlarm(monoNow);", [TA]),
 ("shared: a given alarm's on() that isn't a plain false counts as off", G, "      on = alarm.on() !== false;", "      on = alarm.on();", [TA]),
 ('shared: the gateway says its own lines for a given alarm too', G, "  const ownAlarm = o.alarm === undefined;", "  const ownAlarm = true;", [TA]),
 # ---- error-alarm.ts: the shared alarm's lines
 ('sharedlines: the on line is never said', EA, "          wasOn = true;" + NL + "          say(SHARED_ON_LINE);", "          wasOn = true;", [TE, TA]),
 ('sharedlines: the off line is never said', EA, "        wasOn = false;" + NL + "        say(SHARED_OFF_LINE);", "        wasOn = false;", [TE, TA]),
 ('sharedlines: the on line at every note while on', EA, "        if (!before && alarm.on()) {" + NL + "          wasOn = true;", "        if (alarm.on()) {" + NL + "          wasOn = true;", [TE, TA]),
 ('sharedlines: a clock that throws at a look counts as off', EA, "      } catch {" + NL + "        return true;" + NL + "      }" + NL + "      if (wasOn && !on) {", "      } catch {" + NL + "        return false;" + NL + "      }" + NL + "      if (wasOn && !on) {", [TE]),
 # ---- decision 47: an immediate close goes through the error alarm
 ('closes: check 2 refuses an immediate close while the alarm is on', G, None, nth(ALARM + NL, ALARM_ALL + NL, 1), [TL]),
 ('closes: the look before the commit refuses an immediate close while the alarm is on', G, None, nth(ALARM + NL, ALARM_ALL + NL, 2), [TL]),
 ('closes: the alarm at the signing withdraws an immediate close', G, MAY_ALARM, "          !alarmOn() &&" + NL, [TL]),
 ('closes: the alarm at the signing lets a resting order go', G, MAY_ALARM, "          (close || true) &&" + NL, [TL, TA]),
 ("closes: the alarm at a move's signing lets the move go", G, "        mayStillSend: () => !stopped && o.stopping.isStopping() === false && !alarmOn() && !lockSet() && tradingAccount() === request.subaccount", "        mayStillSend: () => !stopped && o.stopping.isStopping() === false && !lockSet() && tradingAccount() === request.subaccount", ['packages/core/src/gateway/gateway-amend-outcomes.test.ts'])
]

GROUPS = {
    'closes': 'an immediate close goes through the error alarm, at both looks and the signing (decision 47)',
    'sharedlines': "the shared alarm's on and off lines, once each (decision 46)",
    'shared': "the alarm given is the gateway's own (decision 44's 82a: one alarm for both gateways)",
    'on': 'when it is on: 5 failures, the oldest of them less than 60 s old, `>=` and `<` exactly',
    'hooks': 'the gateway\'s hooks: a failure noted after a create and a cancel, the injected clock, a clock that throws, the on line and the off line once each',
    'place': 'the alarm after the stopping state and again before the commit, and cancels still going',
    'lock': 'the trading lock (check 3): `lockSet` (anything but a plain false, and a throw, is set), its place after the alarm and before the group, the look before the commit, `mayStillSend`, the reason, and only an immediate close let through (decision 43\'s 65a)',
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
