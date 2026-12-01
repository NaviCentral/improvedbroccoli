# Removing the latch and the production-orders switch (the perps phase's step 5c)

The working map for decisions 41 and 43: what each file does with the kill switch's latch, its re-arm and the production-orders switch,
and what changes. Made on 2026-11-30 from a read of the tree at `591c114`; line numbers drift, so the files and what they hold are the
guide. Two commits, each reviewed at xhigh, with its production check put to the owner first:

- **5c-1, the production-orders switch goes** (decision 41: in production the app's orders are live). Committed on 2026-12-01; its production check passed the same day.
- **5c-2, the kill switch without a latch** (decisions 41 and 43).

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
