"""Mutation checks for the perps side's composition, part 5e-2, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/perps/side.ts (tests: packages/core/src/perps/side.test.ts): the perps side that joins the gateway, the closer,
the margin group keeper and the start-up (the perps phase's step 5e-2; decisions 39, 40, 44, 45 and 46, the owner's 96a). Each part's
own rules are its own script's (mutate-perps-gateway.py, -closer.py, -margin-group.py). What the entries aim at, one per link or rule
whose failure would cost the most:
- built only in a production run that isn't simulated;
- takes only until step 6 (decision 46's 100a): a resting entry is refused before the gateway sees it;
- the links: the gateway's group, start-up, closing and close-at-once looks; the closer's entry part (its cancels, the subaccount);
- the start-up: the held group in its groups, the file's group once main read it (96a), run only once the held group is known and the
  trading key may place orders;
- the feed's events reach the gateway and the keeper; stop() ends the gateway.

Not entries, on purpose: the fixed lines' wording; the defensive catches (`quietly`, the catches in `place` and `close`); a second
start-up run (the start-up's own `run` goes once, so `startRan` is a second guard and its removal an equivalent change).
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
S = 'packages/core/src/perps/side.ts'
T = 'packages/core/src/perps/side.test.ts'

M = [
 # ---- where it is built
 ('env: a simulated run builds it', S, "  if (o.environment !== 'production' || o.synthetic !== false) throw", "  if (o.environment !== 'production') throw", [T]),
 ('env: another environment builds it', S, "  if (o.environment !== 'production' || o.synthetic !== false) throw", "  if (o.synthetic !== false) throw", [T]),
 # ---- takes only (decision 46's 100a)
 ('takes: a resting entry reaches the gateway', S, "        if (!stopped && isObject(copy) && copy.take !== true) {", "        if (false) {", [T]),
 ("takes: the caller's own object goes to the gateway", S, "        return gateway.place(copy as PerpEntryIntent)", "        return gateway.place(intent as PerpEntryIntent)", [T]),
 ('takes: no copy is taken', S, "      const copy: unknown = isObject(intent) ? { ...intent } : intent;", "      const copy: unknown = intent;", [T]),
 ('takes: a truthy take that is not true passes', S, "        if (!stopped && isObject(copy) && copy.take !== true) {", "        if (!stopped && isObject(copy) && !copy.take) {", [T]),
 ('held: a heldUnknown that throws counts as known', S, "    heldUnknown = true;", "    heldUnknown = false;", [T]),
 # ---- the links
 ('link: entries go before the start-up is done', S, "    startedUp: () => startUp.done() && bareAtStart.done(),", "    startedUp: () => bareAtStart.done(),", [T]),
 ('link: entries go while a close runs', S, "    closing: (t) => closer.closing(t),", "    closing: () => false,", [T]),
 ('link: a close at once is never asked', S, "    closeAtOnce: (t, why) => closer.closeAtOnce(t, why),", "    closeAtOnce: () => undefined,", [T]),
 ("link: an entry carries init's held group, unchecked and unsaved", S, "    groupId: () => keeper.groupId(),", "    groupId: () => (typeof o.heldGroup === 'string' ? o.heldGroup : keeper.groupId()),", [T]),
 ("link: a close doesn't cancel the resting entries first", S, "    cancelEntries: (t) => gateway.cancelEntriesIn(t),", "    cancelEntries: async () => undefined,", [T]),
 ("link: a close knows no subaccount of the app's", S, "    ownSubaccount: (t) => gateway.subaccountOf(t),", "    ownSubaccount: () => undefined,", [T]),
 ("link: a close reads the entry's strict market", S, "    reads: closerReadsOf(o.reads),", "    reads: o.reads,", [T]),
 # ---- the start-up
 ("start: the held group is not among the start-up's groups", S, "    groupIds: () => [typeof heldNow === 'string' ? heldNow : undefined, keeper.groupId()],", "    groupIds: () => [keeper.groupId()],", [T]),
 ("start: the keeper's group is not among the start-up's groups", S, "    groupIds: () => [typeof heldNow === 'string' ? heldNow : undefined, keeper.groupId()],", "    groupIds: () => [typeof heldNow === 'string' ? heldNow : undefined],", [T]),
 ('start: it runs while the held group is unknown', S, "    if (stopped || startRan || !heldKnown) return;", "    if (stopped || startRan) return;", [T]),
 ('start: it runs with no trading key', S, "    if (allows !== true) return;" + NL + "    startRan = true;", "    startRan = true;", [T]),
 ("start: the file's group main read is not among its groups", S, "        heldKnown = true;" + NL + "        heldNow = id;", "        heldKnown = true;", [T]),
 ('start: a key change never starts it', S, "      quietly(() => keeper.onKeysChanged(), 'perps side: a key change could not be handled');" + NL + "      lookStart();", "      quietly(() => keeper.onKeysChanged(), 'perps side: a key change could not be handled');", [T]),
 # ---- the feed's events, and stop
 ('feed: a fill never reaches the gateway', S, "      quietly(() => gateway.onFill(fill as MarginFill), 'perps side: a fill could not be handled');", "      void fill;", [T]),
 ('feed: an order update never reaches the gateway', S, "      quietly(() => gateway.onOrderUpdate(update as MarginOrderUpdate), 'perps side: an order update could not be handled');", "      void update;", [T]),
 ('feed: a group update never reaches the keeper', S, "      quietly(() => keeper.onGroupUpdate(update), 'perps side: a group update could not be handled');", "      void update;", [T]),
 ("feed: the feed's state never reaches the gateway", S, "      quietly(() => gateway.onFeedState(live), 'perps side: the feed state could not be handled');", "      void live;", [T]),
 ("saved: main's save never reaches the keeper", S, "      quietly(() => keeper.onSaved(id), 'perps side: a saved group could not be handled');", "      void id;", [T]),
 ('stop: the gateway goes on after stop', S, "      quietly(() => gateway.stop(), 'perps side: the gateway could not be stopped');" + NL, "", [T]),
 # ---- decision 52's 142a: the keeper follows the press and tells main of a trip
 ("trip: the keeper is not told of the press", S, "    stopping: o.stopping," + NL + "    tripped: o.tripped,", "    stopping: { isStopping: () => false, onChange: () => () => undefined }," + NL + "    tripped: o.tripped,", [T]),
 ("trip: the keeper's trip goes nowhere", S, "    tripped: o.tripped," + NL + "    subaccount: o.subaccount,", "    tripped: () => undefined," + NL + "    subaccount: o.subaccount,", [T]),
 # ---- decision 52's 143a, 144a and 150a, and decision 51's 140a
 ("press: the sweep looks for the carried group only", S, "        groupIds: () => [typeof heldNow === 'string' ? heldNow : undefined, keeper.currentGroup()],", "        groupIds: () => [typeof heldNow === 'string' ? heldNow : undefined, keeper.groupId()],", [T]),
 ('press: the sweep cancels at the cancel priority', S, "        priority: 'kill',", "        priority: 'cancel',", [T]),
 ('press: with nothing to look for the sweep waits', S, "        noneIsDone: true," + NL, "", [T]),
 ("press: an earlier press's sweep runs on", S, "      if (earlier !== undefined) quietly(() => earlier.stop(), \"perps side: the earlier press's sweep could not be stopped\");", "      void earlier;", [T]),
 ("press: its end leaves the sweep running", S, "      if (ended !== undefined) quietly(() => ended.stop(), \"perps side: the press's sweep could not be stopped\");", "      void ended;", [T]),
 ('press: its end reads no stops', S, "    const unheld = gateway.afterPress(open);", "    const unheld = open;", [T]),
 ("press: stop() leaves the sweep running", S, "      quietly(() => pressSweep?.stop(), \"perps side: the press's sweep could not be stopped\");" + NL + "      quietly(() => afterPressRounds?.stop()", "      quietly(() => afterPressRounds?.stop()", [T]),
 ('start: the start is done before its bare-position check', S, "    startedUp: () => startUp.done() && bareAtStart.done(),", "    startedUp: () => startUp.done(),", [T]),
 ("refused: the keeper isn't told", S, "    onRefused: (code) => keeper.onOrderRefused(code),", "    onRefused: () => undefined,", [T]),
 # ---- decision 52's 153a and 154a
 ('start: the check waits for the held group', S, "    if (stopped || bareRan) return;", "    if (stopped || bareRan || !heldKnown) return;", [T]),
 ('start: the check runs without the trading key', S, "    if (allows !== true) return;" + NL + "    bareRan = true;", "    bareRan = true;", [T]),
 ('start: a key change never runs the check', S, "      lookStart();" + NL + "      lookBare();" + NL + "    },", "      lookStart();" + NL + "    },", [T]),
 ("press: its end goes by the gateway's memory, not Kalshi's positions", S, "    const unheld = gateway.afterPress(open);", "    const unheld = gateway.afterPress();", [T]),
 ('press: an unheld position is not checked', S, "    if (unheld.length === 0) return true;", "    return true;", [T]),
 ('press: a failed positions read counts as whole', S, "      log(\"perps side: a press ended; the positions could not be read for their stops; they are read again\");" + NL + "      return false;", "      log(\"perps side: a press ended; the positions could not be read for their stops; they are read again\");" + NL + "      return true;", [T]),
 ('press: a new press keeps the last check', S, "      if (checking !== undefined) quietly(() => checking.stop(), \"perps side: the check after a press could not be stopped\");", "      void checking;", [T]),
]

GROUPS = {
    'start': "the start's check for bare positions runs in its own rounds once the trading key is held, and the start is done only when it is too (decision 52's 153a)",
    'press': "a press's sweep is the start-up's rounds afresh for each press, for the keeper's current group, at the kill priority; its end stops it and reads the stops (decision 52's 143a and 144a)",
    'start': "the start's rounds check the open positions' stops after the cancels (decision 51's 140a)",
    'refused': "the gateway's refusals go to the keeper (decision 52's 150a)",
    'trip': "the keeper is given the press's state and the trip's report as the side was (decision 52's 142a)",
    'held': "init's marginGroupUnknown read once; a read that throws counts as unknown (96a)",
    'env': 'built only in a production run that is not simulated',
    'takes': 'takes only until step 6: a resting entry is refused before the gateway (decision 46, 100a)',
    'link': "the parts' links: the group, the start-up, a close under way, a close at once, the close's entry part and its lenient read",
    'start': "the start-up's groups, and its one run once the held group is known and the trading key may place orders (96a)",
    'feed': "the margin feed's events reach the gateway and the keeper",
    'saved': "main's save reaches the keeper",
    'stop': 'stop() ends the gateway',
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
