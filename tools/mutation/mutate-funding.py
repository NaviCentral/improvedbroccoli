"""Mutation checks for the shard funding (Kenning's decision 42), a guarded path (the money improvedbroccoli moves between its own exchange shards): each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/funding/ (limits.ts, transfer-client.ts, shard-cash.ts, mover.ts, funding.ts, and for Kalshi's failed state funding-store.ts and watch.ts) and the gateway's cancels-only look in
packages/core/src/gateway/gateway.ts (tests: gateway-cancels-only.test.ts), and the funding's `startUpSettled` as packages/core/src/core-control.ts wires it (test:
core-control.test.ts, the block "the shard funding (Kenning's decision 42)"). The rules are the headers of those files, docs/order-entry.md ("As built (shard funding)")
and Kenning's decisions 38, 42 and 62.
What the 19 entries aim at, one per rule whose failure would cost the most:
- the limits: the $100 day, checked before any move; the transfer client's own ceiling on one move in centicents; and the client's refusal of a transfer ID already sent;
- the stops: a press of the kill switch under way (the stopping state; decision 43: it replaced the latch) stops every move; and so does a start-up check (Kenning's decision 62) not yet settled, which the core tells the funding as `startUpSettled`
  and funding names 'start-up-check' (fluffyfiesta's decision 27 point 1, fluffyfiesta's decision 28 point 6: the floor could top up shards 2 and 3 before the check had looked for a group
  tripped while improvedbroccoli was closed), both in the core's wiring and in funding's own look (settled only when exactly true); and a trip the check tells
  that no slot took (an index with no slot, or a slot that threw) is told to main by the core, so main presses the kill switch (decision 43);
- the cash view: the cash still leaving a shard (`pendingOut`) is subtracted from what it can give;
- the mover: the client's in-queue `mayStillSend` ask (right before the request is signed), the journal written before the request (not after), and the order path
  answering `moved` only after every move is complete;
- the gateway: a trading key held for cancels only places nothing (check 1 and the last look);
- a transfer Kalshi failed (decision 28): read, not unreadable; counted against its day (the owner's 14a); final; ended by a status read
  and by a lookup, not left followed; refusing the order that waited on it as Kalshi's refusal; and holding the floor's top-ups for a minute.

Fitted to the 300-entry cap (the owner's decision, 2026-11-23; Kenning's decision 22): 19 entries for the rules whose failure would cost the most; the other funding rules are guarded by their behaviour tests only (packages/core/src/funding/*.test.ts, gateway-funding.test.ts).

Not entries, on purpose (no test could see a difference, or each of two guards covers the other):
- the order client's create guard (`createKey`, orders.ts) beside the gateway's own look: the gateway's check 1 and last look are removed together in the cancels-only entry,
  and orders.test.ts's guard is a second layer;
- the first of the two `monoNow() >= deadline` looks in the mover's `prepare`: the second look (and `sendMoves`) refuse the same order with the same word.

Cut to the money path (Kenning's decision 22), then fitted to the cap: 9 entries; the start-up check's entries added on 2026-11-27 (12);
Kalshi's failed state's on 2026-11-30 (19, decision 28 and the owner's 18a).
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
F = 'packages/core/src/funding/'
LIM = F + 'limits.ts'
CLIENT = F + 'transfer-client.ts'
CASH = F + 'shard-cash.ts'
MOVER = F + 'mover.ts'
STORE = F + 'funding-store.ts'
WATCH = F + 'watch.ts'
FUND = F + 'funding.ts'
FLOOR = F + 'floor.ts'
G = 'packages/core/src/gateway/gateway.ts'
CC = 'packages/core/src/core-control.ts'
T_LIM = F + 'limits.test.ts'
T_CLIENT = F + 'transfer-client.test.ts'
T_CASH = F + 'shard-cash.test.ts'
T_PLAN = F + 'plan.test.ts'
T_MOVER = F + 'mover.test.ts'
T_STORE = F + 'funding-store.test.ts'
T_WATCH = F + 'watch.test.ts'
T_FM = F + 'failed-move.test.ts'
T_FLOOR = F + 'floor.test.ts'
T_FUND = F + 'funding.test.ts'
T_GC = 'packages/core/src/gateway/gateway-cancels-only.test.ts'
T_CCS = ['packages/core/src/core-control.test.ts', 'packages/core/src/core-control-orders.test.ts', 'packages/core/src/core-control-gateway.test.ts', 'packages/core/src/core-control-sweep.test.ts']  # core-control.test.ts, split by area (decision 48)


# the journal write of `sendMoves`, taken from before the request and put after it
APPEND = "await deps.store.append({ clientTransferId: id, from: m.from, to: m.to, amountMicro: m.amountMicro, localDate, requestedAtMs: deps.now(), why });"
AFTER_REQUEST = "      if (outcome.kind === 'accepted' || outcome.kind === 'unknown') {" + NL + "        // The cash left the source"

# the gateway's cancels-only looks (check 1 and the last look before the commit), which are the same line
KEY_LOOK = "    if (!ordersKeyAllows()) return { refused: 'cancels-only' };" + NL

def gone(old, total=1):
    """Every one of the `total` places `old` is found removed."""
    def f(text):
        c = text.count(old)
        if c != total:
            raise ValueError(f'pattern found {c} times, not {total}: {old[:60]!r}')
        return text.replace(old, '')
    return f


M = [
 # ---- limits.ts
 ('limits: the $100 day is not checked', LIM, "if (!Number.isFinite(dayLeftMicro) || total > dayLeftMicro)", "if (!Number.isFinite(dayLeftMicro))", [T_LIM, T_PLAN]),

 # ---- transfer-client.ts
 ('client: no ceiling on a move in centicents', CLIENT, "amountCenticents > MOVE_MAX_CENTICENTS ||", "false ||", [T_CLIENT]),
 # Both looks go together: the one at the call and the one at the move's turn in the queue each refuse a reused ID on their own.
 ('client: a transfer ID already sent is sent again', CLIENT, None, sub(("sentIds.has(clientTransferId) ||", "false ||"), ("if (sentIds.has(r.clientTransferId)) return refusedLocally('bad-request');", "if (false) return refusedLocally('bad-request');")), [T_CLIENT]),

 # ---- funding.ts: the stops
 ('stops: a press of the kill switch under way does not stop a move', FUND, "if (deps.stopping() !== false) return 'stopping';", "", [T_FUND]),
 # Settled only when exactly true: under `=== false`, a check not told yet (undefined) or a stray value ('yes', 1, null) lets a move through
 # (killed by "waits for the start-up check (fluffyfiesta's decision 28 point 6): anything but a plain true is not settled")
 ('stops: a start-up check not told yet counts as settled in funding\'s own look', FUND, "if (deps.startUpSettled() !== true) return 'start-up-check';", "if (deps.startUpSettled() === false) return 'start-up-check';", [T_FUND]),
 # ---- core-control.ts: the funding's `startUpSettled` (killed by "is told the money key, ... no start-up check settled, and no group tripped")
 ('stops: a start-up check not settled does not stop a move', CC, "startUpSettled: () => startUpCheck?.settled() === true,", "startUpSettled: () => true,", [*T_CCS]),
 # ---- core-control.ts: a trip while closed that no slot took (killed by "tells main of a trip while closed ... unless the keepers answer exactly true (false: true)")
 ('stops: a trip while closed that no slot took is not told to main', CC, "          if (groupKeeper.tripWhileClosed(exchangeIndex) !== true) toMain({ type: 'order-group-tripped', why: 'while-closed' });", "          groupKeeper.tripWhileClosed(exchangeIndex);", [*T_CCS]),

 # ---- shard-cash.ts: what a shard can give
 ('cash: cash still leaving the shard is not subtracted', CASH, "    holds += out;" + NL, "", [T_CASH]),

 # ---- mover.ts
 ('mover: the in-queue ask right before the request is signed is dropped', MOVER, "mayStillSend: () => stopNow() === undefined && !(why === 'order' && pastDeadline())", "mayStillSend: () => true", [T_MOVER]),
 ('mover: the journal is written after the request, not before', MOVER, None, sub((APPEND, "/* the write is made after the request */"), (AFTER_REQUEST, "      " + APPEND + NL + AFTER_REQUEST)), [T_MOVER]),
 ('mover: the order path answers moved without every move complete', MOVER, "if (got.kind !== 'wait') return got;", "return got.kind === 'wait' ? { kind: 'moved' } : got;", [T_MOVER]),

 # ---- Kalshi's failed state (decision 28)
 ('failed: a failed transfer is unreadable again', CLIENT, "if (status !== 'pending' && status !== 'complete' && status !== 'failed') return null;", "if (status !== 'pending' && status !== 'complete') return null;", [T_CLIENT, T_FM]),
 ('failed: a failed move is not counted against the day', STORE, "(e.localDate === localDate && e.state !== 'refused' ? sum + e.amountMicro : sum)", "(e.localDate === localDate && e.state !== 'refused' && e.state !== 'failed' ? sum + e.amountMicro : sum)", [T_STORE, T_FM]),
 ('failed: a failed entry can change again', STORE, "const FINAL: readonly MoveState[] = ['complete', 'refused', 'failed'];", "const FINAL: readonly MoveState[] = ['complete', 'refused'];", [T_STORE]),
 ('failed: a status read of failed leaves the move followed', WATCH, "    if (read.kind === 'failed') {" + NL + "      checkTransfer(f, read.transfer);" + NL + "      return endFailed(f, {});" + NL + "    }" + NL, "", [T_WATCH, T_FM]),
 ('failed: a lookup that finds it failed takes it for pending', WATCH, "      if (read.transfer.status === 'failed') return endFailed(f, { transferId });" + NL, "", [T_WATCH, T_FM]),
 ('failed: the floor tops up during the hold after a failed move', FLOOR, "      if (holdTimer !== undefined) {" + NL + "        held = true;" + NL + "        continue;" + NL + "      }" + NL, "", [T_FLOOR]),
 ('failed: the order waiting on a failed move is refused as unknown', MOVER, "        if (settled === 'failed') return { kind: 'refused', reason: 'funding-refused' };" + NL, "", [T_MOVER]),

 # ---- gateway.ts
 ('gateway: a key held for cancels only is not refused at check 1 or at the last look', G, None, gone(KEY_LOOK, 2), [T_GC]),
]

GROUPS = {
    'limits': 'the $100 day is checked before any move',
    'client': 'the transfer client\'s ceiling in centicents and its refusal of an ID already sent',
    'stops': 'a press of the kill switch under way stops every move, and so does a start-up check not yet settled; a trip while closed that no slot took is told to main',
    'cash': 'the cash still leaving a shard is subtracted from what it can give',
    'mover': 'the in-queue ask, the journal before the request, and moved only when every move is complete',
    'gateway': 'a cancels-only key places no order',
    'failed': "a transfer Kalshi failed is read, counted, final, ended by a read or a lookup, and refuses its order (decision 28)",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
