"""Mutation checks for the core's wiring of the perps side, part 5e-2, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/core-control.ts's perps wiring (tests: packages/core/src/core-control-perps.test.ts): the perps phase's step 5e-2
(decision 46; the owner's 96a; decision 44's 82a for the one alarm). The side's own links are mutate-perps-side.py's. What the entries aim at:
- the one error alarm, made in `init` and given to the event gateway (and the side);
- the side built only in a real run, with init's held margin group and whether it is known (96a), the margin order client at the perps
  write budget, the trading key's limit, and the margin feed's liveness;
- the margin feed's events, main's `margin-group-saved` and `margin-group-known` (only after an init that said unknown), and key changes
  reaching the side;
- the side stopped at shutdown, before the margin feed.

Not entries, on purpose: the fixed lines' wording; `toPerpsSide`'s catch; the failed-init backstop's stop (a second guard behind
`stopChannel`'s).
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
C = 'packages/core/src/core-control.ts'
T = 'packages/core/src/core-control-perps.test.ts'
RW = 'packages/core/src/rest-wiring.ts'
RWT = 'packages/core/src/rest-wiring.test.ts'

M = [
 # ---- the one alarm (decision 44's 82a)
 ('alarm: the event gateway keeps its own alarm', C, "        ...(errorAlarm === undefined ? {} : { alarm: errorAlarm }),", "        ...{},", [T]),
 # ---- where the side is built
 ('build: a simulated run builds the side', C, "        if (!synthetic) {" + NL + "          startMarginFeed();" + NL + "          startSide(marginClient, marginAccount);", "        startSide(marginClient, marginAccount);" + NL + "        if (!synthetic) {" + NL + "          startMarginFeed();", [T]),
 ("build: init's held group is not handed on", C, "          heldGroup: runMarginGroup,", "          heldGroup: undefined,", [T]),
 ('build: an unknown held group is taken as known (96a)', C, "          heldUnknown: runMarginGroupUnknown,", "          heldUnknown: false,", [T]),
 ('build: the writer is at another budget than the perps writes', C, "        writer = createPriorityWriter({ tokensPerSecond: PERPS_WRITE_TOKENS_PER_SECOND });", "        writer = createPriorityWriter({ tokensPerSecond: 100 });", [T]),
 ('build: a cancels-only key lets the side place', C, "          ordersKeyAllows: () => accountKeys?.ordersAllowed() === true,", "          ordersKeyAllows: () => accountKeys?.trading() !== undefined,", [T]),
 ('build: the feed always counts as live', C, "          feedLive: () => marginFeed?.isLive() === true,", "          feedLive: () => true,", [T]),
 # ---- the feed's events
 ('feed: a fill never reaches the side', C, "            toPerpsSide((side) => side.onFill(fill), 'perps: a fill could not be handed on');", "            void fill;", [T]),
 ('feed: an order update never reaches the side', C, "            toPerpsSide((side) => side.onOrderUpdate(update), 'perps: an order update could not be handed on');", "            void update;", [T]),
 ('feed: a group update never reaches the side', C, "            toPerpsSide((side) => side.onGroupUpdate(update), 'perps: an order group update could not be handed on');", "            void update;", [T]),
 ("feed: the feed's state always says live", C, "            toPerpsSide((side) => side.onFeedState(marginFeed?.isLive() === true), 'perps: the feed state could not be handed on');", "            toPerpsSide((side) => side.onFeedState(true), 'perps: the feed state could not be handed on');", [T]),
 # ---- main's messages and the keys
 ("main: a saved margin group never reaches the side", C, "          if (files !== undefined && !shuttingDown) toPerpsSide((side) => side.onSaved(msg.id), 'perps: a saved group could not be handed on');", "          void msg;", [T]),
 ("main: margin-group-known never reaches the side", C, "            toPerpsSide((side) => side.onHeldKnown(msg.id), 'perps: the held group could not be handed on');", "            void msg;", [T]),
 ("main: margin-group-known is taken after an init that didn't say unknown", C, " && runMarginGroupUnknown !== false && runMarginGroupUnknown !== undefined) {", ") {", [T]),
 ('keys: a key change never reaches the side', C, "              toPerpsSide((side) => side.onKeysChanged(), 'perps: a key change could not be handed on');", "              void 0;", [T]),
 # ---- shutdown
 ('stop: the side is not stopped before the margin feed', C, "    stopPerpsSide();" + NL + "    try {" + NL + "      marginFeed?.stop();", "    try {" + NL + "      marginFeed?.stop();", [T]),
 # ---- the clocks (5e-2's review): Kalshi's measured time for the order client and the perps account reads
 ("clock: the margin order client signs with the PC's time", C, "          now: () => kalshiClock.signNow()," + NL + "          tradingKey: () => accountKeys?.trading(),", "          now: () => Date.now()," + NL + "          tradingKey: () => accountKeys?.trading(),", [T]),
 ("clock: the perps account reads sign with the PC's time", C, "{ environment, synthetic, signNow: () => kalshiClock.signNow(), log }", "{ environment, synthetic, log }", [T]),
 ("clock: the perps REST client drops the time it is given", RW, "...(signNow === undefined ? {} : { signNow: () => signNow() })", "...({})", [RWT]),
 # ---- a wake
 ('resume: the margin feed waits for its watchdog after a wake', C, "                marginFeed?.resume();", "                void 0;", [T]),
 # ---- decision 52's 142a: the margin group's trip runs a press in main
 ("trip: the side's trip is not told to main", C, "          tripped: () => toMain({ type: 'order-group-tripped' }),", "          tripped: () => undefined,", [T]),
 # ---- decision 52's 143a: kill-swept waits for the perps side's sweep too
 ('press: no perps sweep is asked', C, "            sweepForKill();" + NL + "            perpsSweepForKill();", "            sweepForKill();", [T]),
 ('press: kill-swept goes on the event sweep alone', C, "      if (eventSweptFor !== killSeq || perpsSweptFor !== killSeq) return;", "      if (eventSweptFor !== killSeq) return;", [T]),
 ('press: kill-swept goes twice', C, "      if (killSeq === 0 || answeredFor === killSeq || stoppingState?.isStopping() === false) return;", "      if (killSeq === 0 || stoppingState?.isStopping() === false) return;", [T]),
 ("press: an earlier kill's perps sweep counts", C, "        if (seq !== killSeq) return;", "        if (false) return;", [T]),
 ('press: with no perps side the press waits', C, "    if (side === undefined || perpsSideStopped) {" + NL + "      perpsSweptFor = seq;", "    if (side === undefined || perpsSideStopped) {", [T]),
 ('press: the event sweep alone never answers', C, "        eventSweptFor = killSeq;" + NL + "        answerIfSwept();", "        eventSweptFor = killSeq;", [T]),
]

GROUPS = {
    'press': "a kill asks the perps side for its sweep, and kill-swept goes once both sweeps have ended for the newest kill, once (decision 52's 143a)",
    'trip': "the side's margin group trip goes to main as order-group-tripped (decision 52's 142a)",
    'clock': "the margin order client and the perps account reads sign with Kalshi's measured time",
    'resume': 'the margin feed reconnects at a wake',
    'alarm': 'one error alarm, given to the event gateway too (82a)',
    'build': "the side built only in a real run, with init's held group, 96a's unknown, the perps write budget, the key's limit and the feed's liveness",
    'feed': "the margin feed's events reach the side",
    'main': "main's margin-group-saved and margin-group-known reach the side; known only after an init that said unknown",
    'keys': 'a key change reaches the side',
    'stop': 'the side stops at shutdown, before the margin feed',
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
