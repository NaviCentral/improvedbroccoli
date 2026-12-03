# Removing the latch and the production-orders switch (the perps phase's step 5c)

*History (decision 53, 2026-12-02). This describes the removal of the kill switch's latch and the production-orders switch, step 5c of the perps money path that improvedbroccoli built and cut on 2026-12-02 when it stopped placing orders (docs/decisions.md, decision 53; docs/plan.md, "The cut"). Nothing in it is in the code now: the kill switch itself went with the cut. It is kept as the record of what was built and checked.*

The working map for decisions 41 and 43: what each file does with the kill switch's latch, its re-arm and the production-orders switch,
and what changes. Made on 2026-11-30 from a read of the tree at `591c114`; line numbers drift, so the files and what they hold are the
guide. Two commits, each reviewed at xhigh, with its production check put to the owner first:

- **5c-1, the production-orders switch goes** (decision 41: in production the app's orders are live). Committed on 2026-12-01; its production check passed the same day.
- **5c-2, the kill switch without a latch** (decisions 41 and 43). Committed on 2026-12-01; its production check passed the same day.

Main and the core change together in each: the core counts the switch off until main tells it otherwise, so a main that stopped sending
it before the core stopped needing it would see every order refused; the latch is the same.

## 5c-1: the production-orders switch

**The protocol** (`packages/protocol/src/index.ts`): `ProductionOrdersState`, `ProductionOrdersApi`, the bridge's `productionOrders`, the
`production-orders` message, and `'production-off'` in the gateway's refusals and in `FundingStatus.stopReason` go.
`kalshi/orders.ts`'s unused `LocalRefusal` `'production-off'` goes.

**The core:**
- `gateway/production.ts` and its test go. The gateway keeps a fail-closed environment check of its own (production only), the
  `simulated` refusal, `cancels-only`, the error alarm and the lock; its `productionOrdersOn` option, `productionSettingOn`,
  `productionStillAllowed`, the checks before the commit and in `mayStillSend` (a create's and an amend's), the refusal word and the
  funding stop's `production-off` go.
- `core-control.ts`: the `production-orders` case and `productionOrdersOn`, passed to the gateway and to funding.
- Funding (`funding.ts`, `mover.ts`, `floor.ts`): the `productionOn` input, `productionTold` (no longer needed to be ready) and the stop
  reason `production-off`.
- The replay harness: no `production-orders` message.
- Tests: `gateway-production-setting.test.ts` goes; the gateway tests that mock `./production` (cap-production, caps-lift, account,
  resend) or name `production-off` (checks, alarm, send, take, funding, amend-checks, book) change; funding's, the core control's.

**Main** (`apps/desktop/src`): `production-orders.ts`, `production-orders-holder.ts`, `production-orders-ipc.ts`, their tests and
`main-production-orders.test.ts` go. `main.ts` loses the switch's build, load, ready message and quit; `preload.ts` and
`preload-channels.test.ts` lose `productionOrders`; `main-audit.ts` loses `createProductionOrdersAudit`; `main-caps-lift.test.ts` takes
new anchors; comments in `electron-keys.ts`, `key-paths.ts`, `key-service.ts` and `tray.ts`.

**The page** (`packages/ui/src`): `ProductionOrdersMarker.tsx` and its test go; `App.tsx` loses the chip and One-click's production
watch; One-click (`ticket/one-click.ts`, `chart/OneClickChip.tsx`), the ticket's reasons and the account's funding words lose
`production-off`; `CapsLiftedMarker`'s detail words; `window-render.test.tsx`.

**The fake core and Playwright:** `desk.ts` and `page-shim.ts` lose `productionOrders`; `markers.e2e.ts` loses its production block (6
tests); `chart-orders.e2e.ts` and `smoke.e2e.ts` change.

**Tools:** `tools/checks/packaged/part-c.mts` goes, with `run.mts`'s part C and its `--exe`; `guarded-paths.txt` and `budgets.mts` lose
the `production-orders` and part C globs; `mutate-production.py` goes (its environment entry moves to the gateway's); entries in
`mutate-gateway-checks.py`, `mutate-gateway-send.py` and `mutate-setting-requests.py` go; `tools/README.md`.

**Docs:** `stopping.md` ("Production only", the funding stops, the markers' production rules), `desktop.md`, `order-entry.md` (check 1),
`screen.md` (the status line), `open-items.md` (part C).

## 5c-2: the kill switch without a latch

**The protocol:** `KillSwitchState` becomes the press's own state (stopping or not, and the last press's note); `RearmOutcome`,
`rearm`, `rest-check` and `rest-check-result`, `init.latched` and the `latch` message go; a `kill` message from main starts the core's
cancels (decision 43); `'latched'` leaves the refusals and the funding stops; the audit kinds stay.

**The core:**
- `gateway/latch-state.ts` and its test go; the gateway's latch checks go, and the lock lets an immediate close, the Close's close and a
  resend of a stored close through (decision 43, 65a).
- The sweep (`kill-switch/sweep.ts`) starts on `kill`, cancels only orders committed before the press, and reports when it is done;
  the gateway refuses new orders while it runs. `kill-switch/rest-check.ts` goes.
- The group keeper (`order-group/group-keeper.ts`): a trip of its own runs the press's steps (63a); the kill switch's own trigger is
  not read as a trip.
- The flip guard and funding lose their latch inputs; `core-control.ts`'s init, `latch` case and quit wait change; the replay
  harness and sequences 06 and 09 use `kill`.

**Main:** `latch.ts` goes, its file-writing pieces moving to a neutral module beside the trading lock (`trading-lock.ts` imports
them); `latch-holder.ts` becomes the order groups' holder with a file of its own (64a); `latch-node-io.ts` is renamed;
`kill-switch.ts` loses the latch, the re-arm and `resumeAtStart`, its press becoming kill, trigger, reset; `kill-switch-rest-check.ts`
goes; `order-group-start-reset.ts` resets at every start; the caps lift ends at a press (66a); the audit writes `latch`/`pressed`
(69a); the tray's menu and tooltip; `main.ts`'s wiring.

**The page:** `KillSwitch.tsx` and `kill-switch-model.ts` lose the band and Re-arm and gain STOPPING and the note (67a);
`follow-kill-switch.ts`, `CapsLiftedMarker`, `order-groups-model.ts`, `alerts-model.ts`, One-click and the ticket lose `latched`.

**The fake core and Playwright:** `desk.ts`, `page-shim.ts`; `markers.e2e.ts`'s latch and re-arm tests, `ticket.e2e.ts`,
`chart-orders.e2e.ts`, `funding.e2e.ts`.

**Tools:** `mutate-core-latch.py`, `mutate-latch.py`, `mutate-latch-io.py`, `mutate-kill-switch-rest-check.py` and
`mutate-rest-check.py` go; `mutate-latch-holder.py`, `mutate-kill-switch.py`, `mutate-caps-lift.py`, `mutate-sweep.py`,
`mutate-group-keeper.py`, `mutate-funding.py`, `mutate-flip-guard.py` and `mutate-gateway-stops.py` change; packaged part A checks a
press by STOPPING and its note (68a); `guarded-paths.txt` and `budgets.mts` lose the `latch` globs and gain the new modules.

**Docs:** `stopping.md` ("The kill switch and the latch", the order group's trip, the lock, the markers), `desktop.md`, `order-entry.md`,
`screen.md`, `positions.md`, `open-items.md`.

## 5c-2 as designed (2026-12-01)

The interfaces 5c-2's parts meet at, settled before the work was split. Everything else is each file's own.

**A press, end to end.** Main's kill switch (`kill-switch.ts`) is the press's one owner, in memory only:
1. A press (the button, the tray, the hotkey, or `order-group-tripped` from the core) takes a new id (1, 2, ...), sets `stopping`, and
   at once tells the core `{ type: 'kill', id }` and triggers every order group main holds (the trigger loop, as before: retried, 1 s
   doubling to 30 s, each call cut off at 10 s). The caps' lift ends, and the audit gets one row (`latch` / `pressed`; a trip's carries
   the code `trip` or `while-closed`).
2. The core sets its stopping state (the gateway refuses every new order, closes included, `stopping`), and sweeps: the sweep, as
   before, cancels every resting order of improvedbroccoli's until Kalshi's caught-up list shows none. Only a sweep that began after the
   newest `kill` counts: when it is done the core answers `{ type: 'kill-swept', id }` with the newest id; a sweep that began before it
   is followed by a fresh one. No order is committed while stopping, so "the orders placed before the press" are every one the sweep
   finds. A simulated run answers at once (it places nothing).
3. Once every trigger is confirmed and the core's `kill-swept` names the press's id, main resets every group it holds, retried (1 s
   doubling to 30 s, each call cut off at 10 s) until Kalshi confirms each. Then it clears `stopping`, records `done` (the time and the
   groups reset), and tells the core `{ type: 'kill-over', id }`; the core takes orders again.
4. A press during a press starts over at 1 with a new id; the earlier one's loops are dropped. Nothing waits on the owner, and nothing is
   saved: a quit ends the press, and the next start resets every group (below).

`waitingFor` says what the press waits on: `triggers` while a trigger isn't confirmed, then `cancels` until the core's answer, then
`resets`. A press with no core running waits at `cancels`; main sends `kill` right after `init` to a core that starts while a press
is under way (so no order can slip in first), and `kill-over` only to a core that has had the press's `kill`.

**The core.** `gateway/latch-state.ts` becomes `gateway/stopping-state.ts`:
`StoppingState { isStopping(): boolean; set(on: boolean): void; onChange(l: (on: boolean) => void): () => void }`,
`StoppingView = Pick<StoppingState, 'isStopping' | 'onChange'>`, `stoppingView(state)`, `createStoppingState(initial: boolean)`; a value
that isn't a boolean counts as stopping. It starts `false` (no `init` field). Every reader of the latch reads it the same way, with
the same fail-closed rule (anything but a plain `false` is stopping): the gateway (option `stopping`; refusal word `stopping` in place
of `latched`), the group keeper (a `triggered` while stopping is main's own and no trip; the trip is told again while not stopping, and
ends when stopping turns false, since main resets the groups before it ends a press), funding (stop reason `stopping`), the flip
guard (skips while stopping) and the sweep (option `stopping`; `onDone(startedAtMs)` once a sweep has ended with nothing left, called
after `sweeping()` turns false, so a `start()` inside it begins a fresh one). `kill-switch/rest-check.ts` goes. The core's `kill`
applies after a good `init`, even after a shutdown began; `kill-over` only after a good `init`, before a shutdown, and only for the
newest `kill`'s id.

**The trading lock lets closes through** (65a): the gateway's three lock looks (check 3, right before the commit, and `mayStillSend`)
refuse only what isn't an immediate close (`kind !== 'close'`; a resend of a stored close is one). New orders, takes, amends and the
Close's resting put-backs are still refused while locked.

**Main.** `latch.ts` goes. Its file pieces that the trading lock uses move to `state-file.ts` (`StateFileIo`, the old `LatchFileIo`;
`OP_TIMEOUT_MS`, `RETRY_MS`, `TRIES`), and `latch-node-io.ts` becomes `state-file-node-io.ts` (`createNodeStateFileIo`). The order
groups get a file of their own (64a), `order-groups-<environment>.json` (`order-groups-synthetic-<environment>.json` in a simulated run),
kept by `order-groups-file.ts` (modelled on the trading lock's store; it also holds `isExchangeIndex`), and held by
`order-groups-holder.ts` (the latch holder's group half: `loadAtStart`, `groups`, `savedGroups`, `savedGroupIndexes`, `groupIndex`,
`addGroup`, `removeGroup`, `onStatus`, `stop`). The latch file's groups aren't carried over: the first start makes new groups, and the
old ones stay on Kalshi, reset and empty, as the cut-over's first ones do. `kill-switch-rest-check.ts` goes. The start-up reset
(`order-group-start-reset.ts`) runs on the core's clean report unless a press is under way; a trip found at start runs a press,
whose resets cover it, so every group is reset at every start. The caps' lift ends at each press and is refused during one. The tray's
item reads "Kill switch: cancel everything now"; the re-arm item and dialog go.

**The page.** No LATCHED band and no Re-arm: while `stopping`, a STOPPING chip (its tooltip says what it waits for); afterwards a note
of what the last press did ("Kill switch at HH:MM: improvedbroccoli's resting orders cancelled; N order group(s) reset"). A `cause` of
`trip` or `while-closed` is the alarm (63a): the alerts list shows it. One-click, the caps' lift and the ticket read `stopping` where they
read the latch.

**As built (2026-12-01), beyond the design above:**
- A `kill` whose id isn't a safe integer still stops and sweeps, but nothing answers it, and no `kill-over` can clear it (main always
  sends a good id).
- The trip's alert is raised for each trip's press, so a runaway that trips again after its group is reset alarms each time.
- The core's shutdown refusal reads "improvedbroccoli is quitting", so it isn't confused with the kill switch's `stopping`.
- `mutate-order-group-start-reset.py` is new: the start-up reset had no mutation script.
- The start-up reset tries a reset Kalshi doesn't confirm again, 1 s doubling to 30 s, until it is confirmed, a press begins, main no longer
  holds the group, or the quit (the first review: it is what resets a group a quit left triggered mid-press).
- A press during a press aborts the earlier press's calls still in flight.
- A `kill` that finds no sweep yet in a real run says so in main's terminal ("no sweep yet; the cancels wait for it"). A real run whose
  sweep is never built leaves a press waiting at the cancels until a quit, refusing orders all the while: with no ledger there is no
  gateway either; a build that fails says "the sweep could not be set up" in main's terminal.
- **A known limit:** a press ends only when the sweep is done, and the sweep, as before, counts an order gone only when Kalshi proves
  it (cancelled, or ended by Get Order). An order the store holds as resting that Kalshi answers "not found" to both its cancel and Get
  Order stays a target, so the press would stay STOPPING until a quit. Under the latch nothing waited on the sweep's end. The owner
  kept it so (75a, 2026-12-01): it costs trading time, never an order left resting; to be looked at again only if it is ever seen.
