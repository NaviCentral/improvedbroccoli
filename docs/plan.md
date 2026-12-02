# improvedbroccoli: TradingView parity for Kalshi

## Summary

improvedbroccoli is fluffyfiesta forked on 2026-11-29 ([decisions.md](decisions.md), decisions 1 and 3). It has fluffyfiesta's money path, which
has traded in production, its event and perp charts, and its orders from the chart. Its goal is TradingView parity for Kalshi's event
contracts and perpetuals, and its primary use is perps orders (decision 12). fluffyfiesta goes on separately with its own plan.

This plan details only the current phase; later phases get one line each. The owner starts each phase, and approving this plan isn't a
start. Each phase has a gate and no time box.

## Why

Carried from fluffyfiesta's plan ("Why"), with what they mean here:

1. **Chart features before orders failed three times.** KVoo spent its last three days on 22 slices of TradingView's chart shell and never
   sent an order. improvedbroccoli starts with orders from the chart already working, so parity is built on a working money path. The breadth
   of the shell is still the risk: parity comes in slices the owner can use, each with its gate.
2. **"Copying screens copies their way of working."** Parity of function, built on Lightweight Charts and this app's own pure modules; not
   TradingView's code, assets, name or logo. TradingView's own charting library isn't licensed for private use (KVoo's research).
3. **Logic grows inside views unless it's kept out.** Bars, indicators, drawings, layouts and the turning of a chart action into an order
   intent are pure modules with their own tests.
4. **Tests and review follow money.** The money path keeps fluffyfiesta's review and tests; parity's screens get Playwright and batched
   reviews.

## Goals and non-goals

**Goals**

1. **The chart-first window.**
   - The chart fills the window, with a top bar holding the symbol and the timeframes.
   - A narrow side panel holds favorites, orders and the ticket.
   - The panel pops out to a second screen while the main window stays open, and orders can be placed from it. That needs a decision on
     the carried rule that takes order messages only from the main window.
2. **TradingView parity**, in slices the owner orders:
   - indicators with their settings;
   - drawing tools;
   - chart types;
   - templates and saved layouts;
   - multi-chart and compare;
   - alerts on drawings and indicators.
3. **Perps orders first** (decision 12): they are the primary use, under the perps safety rules (decision 15). Event contracts stay as
   fluffyfiesta reads and trades them; more for them is Later (decision 13), with YES shown by default (decision 17).

**Non-goals**

- Sharing code with fluffyfiesta (decision 8): money-path fixes are carried by hand.
- Synthetic options (decision 11): no packages, and the payoff preview itself is cut (decision 19).
- Trading unattended (decision 16): the box records around the clock but trades only while a client holds a live session. Kalshi-held
  stops are what protects a position while nobody watches (decision 15).
- The money path on any platform but Windows 11 x64: it runs on the primary workstation (decision 24), then on the box. Clients on other platforms come with the server
  (decision 16).

## Phases

| Phase | Gate |
|---|---|
| **The import** (2026-11-29, at the owner's word) | Against the simulated Kalshi: the carried typecheck, unit tests, Playwright suite, docs links, stand-alone check and mutation scripts' static check pass, and the pre-push hook lets the first push through. No order reaches Kalshi |
| **Cut-over** (2026-11-30, complete that day; its record is [cutover.md](cutover.md)) | Before it: improvedbroccoli's records start at 2026-01-01 (decision 7), the recorder keeps a watched instrument's trades and book snapshots for a rolling hour (decisions 18 and 21), and the raw recorder keeps seven days of files (decision 21). In production, with improvedbroccoli's own new key pair, fluffyfiesta running beside it: a far post-only order placed and cancelled; the kill switch cancelling improvedbroccoli's resting orders and leaving fluffyfiesta's; a 1-contract round trip from the chart |
| **The perps money path**, the primary use (decisions 12, 14 and 15; started by the owner on 2026-11-30; in detail below) | In production, at the minimum quantity on isolated margin: a position opened from the chart with a Kalshi-held stop, the stop changed to a trailing one, the kill switch cancelling a resting perps order and leaving the stop, and the position closed. Its limits are the owner's decision at the phase's start (fluffyfiesta's decision 10) |
| **The server** (decision 16) | In production, from a client on another PC, through the box: a minimum-size perps position opened and closed; with the client's link cut, the box stops trading and the position's stop stays on Kalshi |
| **The chart-first window** | The owner opens and closes a minimum-size perps position from the popped-out window on the second screen, with the main window open |
| **Parity**, one slice at a time, indicators first (decision 20; [parity.md](parity.md) maps them, preliminary) | The owner tries each slice and approves |
| **Later**, one line each | Event contracts beyond what is carried, with YES shown by default (decision 17); news: headlines and each publisher's own summary line from approved feeds, listed and marked on the chart, with no language model (decision 23) |

### The perps money path, in detail (started by the owner on 2026-11-30)

What it proves: improvedbroccoli opens, protects and closes a perps position on Kalshi from the chart, under the perps safety rules
(decision 15). Its gate is the row above. Each step is its own commit or commits. The order path, the gateway and the kill switch get the
money path's review (the table under "Testing and process"), and the owner approves each commit on a guarded path. The facts it rests on
are in [kalshi-facts.md](kalshi-facts.md), "Perpetuals". The cut-over's steps and record are in [cutover.md](cutover.md).

1. **The owner's limits** (decision 30) and **the margin cash, moved by hand** (decision 31). *Decided 2026-11-30.*
2. **The facts the safety rules rest on** (decision 15), open in Kalshi's docs (read 2026-11-30) and settled by production checks in the
   app (decision 32), each as soon as the code below can make it:
   - **whether margin is on for the account** (`GET /margin/enabled`; Kalshi rolls it out member by member), its perps tier and fees: a
     read-only check, once step 3's signed reads exist. *Settled 2026-11-30 (check R): margin is on, the tier is read, and both
     markets have fee rates; the margin feed's signed path is right.*
   - **how an API order opens an isolated position** (isolated positions sit in each market's subaccount, 64 to 4095, but an order's
     `subaccount` is documented for 0 to 63 only), **whether a margin order group's trigger also removes a position's exit trigger**,
     and **whether the account's fills and funding reads take in an isolated position's** (left out, `subaccount` reads "all
     subaccounts", which Kalshi numbers 0 to 63; if they don't, the day's loss reads nothing of the app's trades), **whether a cancelled
     or ended margin order reads with nothing remaining or answers "not found"** (the gateway looks such an order up by its client order
     ID either way), **whether the feed's `post_position` is the subaccount's or the account's**, and **whether the margin order list
     gives a resting entry's `order_group_id`** (the start-up finds the app's orders by it): a minimum-quantity check, once
     steps 3 to 5 can place and guard an order. With takes only until step 6 (decision 46), the margin group's trigger, a cancelled
     order's read and the list's group move to step 6's check;
   - **whether a gap can lose more than an isolated position's margin:** no check can show it, so it stays unverified unless Kalshi's
     docs come to say.

   A fact that breaks a safety rule goes back to the owner before anything more is built on it.
3. **Signed margin reads and the margin feed.**
   - Reads, signed with the read key: positions, balance, risk, orders, fills, order groups and exit triggers.
   - The margin WebSocket's private `fill`, `user_orders` and `order_group_updates`. It has no positions channel, so positions are read
     again over REST after each fill and each reconnect.
   - Its public channels, for the chart's live bar.
   - This is the money path: unit and replay tests against a simulated Kalshi margin.

   *The account's signed reads are built (2026-11-30): whether margin is on, the perps API tier, fee rates, balance and positions
   (`kalshi/margin-account.ts`), and the account check that logs the first three when the read key arrives (`perps/account-check.ts`).
   Its read-only production check is [perps-checks.md](perps-checks.md), check R. The margin feed's private side is built too
   (`live/private-margin-feed.ts`, the event feed's machinery with the margin host, signed path and readers), logging fixed phrases
   until the order path reads it; check R shows whether its unverified signed path is right. Its public side, for the chart's live
   bar, comes with the chart's work.*
4. **The perps order client:**
   - orders: create (limit only: `bid` or `ask`, `client_order_id`, `self_trade_prevention_type`, a time in force), amend, decrease and
     cancel;
   - the isolated exit trigger: set, read and delete, bracket or trailing;
   - margin order groups.

   The money key signs. Perps writes have their own rate-limit bucket.

   *The orders are built (2026-11-30; `kalshi/orders-margin.ts`): create, amend, decrease (by `reduce_to` only) and cancel, and the
   two order reads an unknown outcome needs. They follow the event client's rules, without sharing its code. A create or an amend is
   never resent, and a cancel or a decrease is retried 3 times. It is not wired into the core yet: the gateway (step 5) is its first
   caller, and nothing reaches Kalshi before a production check the owner approves. The isolated exit triggers are built on the same
   client: set (sent once, as a create), read, and delete (retried, as a cancel). So are the margin order groups, as the event groups
   go: create, get and list on the client, and the trigger, the reset, the delete and the limit apart from it, for the kill switch
   (step 6); a trigger stops a reset or a limit's update it overtakes. Step 4 is built.*
5. **The perps gateway** (its design: decisions 34 to 41, 2026-11-30):
   - what it sends: entries (a take or a resting post-only order) and adds, each with its stop, a take-profit only as the bracket's
     other leg, and reduce-only closes (decision 34);
   - the owner's limits (decision 30), counted as decision 35 says; a take's slippage limit, 0.2% (decision 36); a close at up to 1%
     through the book, tried again and then alarmed (decision 37);
   - isolated margin only: a position found on cross is closed at once (decision 38); a position with no stop that the app opened is
     closed, and any other is shown and blocks entries (decision 39); every entry carries the app's margin order group (decision 40);
   - **no entry without a Kalshi-held stop:** the entry and its stop are one intent, and the stop is set as soon as Kalshi allows it: on
     an isolated position, at the entry's first fill; a position whose stop Kalshi refuses, or a read can't confirm, is closed at once
     with a reduce-only immediate-or-cancel order (decision 33);
   - from the order client's review (2026-11-30): the stop is set before any order that would close the position rests (Kalshi
     refuses a new isolated stop while one does); a stop counts only when its status is `active`; a read showing no stop counts as
     unknown when it couldn't read every trigger (`skipped > 0`); a trailing distance stays below the price; one order's amends go one
     after another; from step 5a's review: the day's fills are read from a minute before the day, and a position carrying fees with no
     fill of the day in its market is a day the reads can't see (until the check settles the fact above);
   - never-flip;
   - the trading lock refuses entries, but the stop's set, a close at once and the Close still go; a simulated run and a key held for
     cancels only stop everything (decision 41).

   Mutation tests. In parts, each reviewed and approved: **5a** the reads its limits need (the account's fills, funding history and
   risk, and the margin exchange status); **5b** the limits as pure functions; **5c** the latch and the production-orders switch
   removed from the whole app (decision 41: the kill switch, main, the event gateway, the screens and their docs and tests); **5d** the
   gateway, in three parts (decision 44): **5d-1** an entry and its stop, **5d-2** the closes, **5d-3** the start and the margin group;
   **5e** its wiring, in three parts (decision 46): **5e-1** the perps reads and the shared error alarm; **5e-2** the perps side in
   the core, with the wait for the margin group while main can't read its order groups file (the owner's 96a;
   [perps-gateway.md](perps-gateway.md), "For 5e and step 6"); **5e-3** a small perps ticket, the page's alerts, and the
   minimum-quantity check's run sheet. Takes only, until step 6 (decision 46).

   5c's map, its two commits and the choices it settled (decision 43) are in [latch-removal.md](latch-removal.md).

   *5a and 5b are built (2026-11-30): the account's fills, funding payments and risk and the margin exchange's status
   (`kalshi/margin-account.ts`), and the limits as pure functions (`perps/limits.ts`: decisions 35 to 37 and 42), neither called
   yet. 5c-1 is built (2026-12-01): the production-orders switch is gone, and in production the app's orders go with nothing turned on;
   its production check passed the same day ([perps-checks.md](perps-checks.md), "Check 5c-1"). 5c-2 is built (2026-12-01): the kill
   switch without a latch (decision 43, [latch-removal.md](latch-removal.md), "As built"); its production check passed the same day
   ([perps-checks.md](perps-checks.md), "Check 5c-2"). 5d's build is settled (decision 44, 2026-12-01). 5d-1 is built (2026-12-01):
   an entry and its stop ([perps-gateway.md](perps-gateway.md), `perps/gateway.ts`, not wired yet). 5d-2 is built (2026-12-01): the
   closes (`perps/closer.ts`, decision 45). 5d-3 is built (2026-12-01): the margin group (`perps/margin-group-keeper.ts`, saved by
   main) and the start-up's cancel (`perps/start-up.ts`). 5e's build is settled (decision 46). 5e-1 is built (2026-12-01): the perps
   reads (`perps/reads.ts`) and the shared error alarm. Event closes go through the error alarm (decision 47, the owner's 101a). 5e-2
   is built (2026-12-01): the perps side in the core (`perps/side.ts`, `core-control.ts`) and main's side of 96a. The test suite's
   sprawl is reviewed (decision 48): the rule is in, the core-control tests share one harness and are split by area, and the slowest
   files' setup is cut (the hook's run about 45 s, in vitest's threads pool). 5e-3 is built (2026-12-01): the small perps ticket and the
   page's alerts. Decision 32's check ran ([perps-checks.md](perps-checks.md), "Check 5e-3"): an API order opens on cross margin in the
   primary account, which breaks decision 38. Next: **5f**, perps on cross margin in a subaccount of the app's own with Kalshi's cross
   stop (decisions 49 and 50), in two parts: **5f-1** the subaccount's one-off action, its cash moves and the reads and limits on it, with
   its production check; **5f-2** the gateway, the closer, the keeper and the start-up on it, with the cross stop. Then decision 32's
   check again. 5f-1 is built (2026-12-01): the subaccount made by a one-off action, its own file for the number, the owner's cash
   moves, and the limits on it ([perps-gateway.md](perps-gateway.md), "5f-1"); its production check passed the same day
   ([perps-checks.md](perps-checks.md), "Check 5f-1"). 5f-2 is in (2026-12-02): the gateway, the closer, the keeper and the
   start-up on the subaccount, with Kalshi's cross stop; the isolated trigger calls deleted (129a); a close outside the subaccount
   capped at what the app's own fills put there (130a) ([perps-gateway.md](perps-gateway.md), "5f-2"). Decision 32's check ran
   again (2026-12-02; [perps-checks.md](perps-checks.md), "Check 5f-2"). The subaccount, its margin group and the cross stop work. But
   Kalshi refused the stop sent at the fill and took it 0.1 s later, so the app closed the take at once. **5f-3** is in (2026-12-02;
   decision 51): a stop Kalshi refuses is sent again for about a second (never one a resend can't clear), more of Kalshi's codes are
   logged, and a close that ends flat reads the stops left ([perps-gateway.md](perps-gateway.md), "5f-3"). Decision 32's check passed the
   third time (2026-12-02; [perps-checks.md](perps-checks.md), "Check 5f-3"). Step 5 is done.*
6. **The kill switch for perps, and resting entries** (decision 52; begun by the owner on 2026-12-02). It no longer latches (decision 41):
   - **6-1, main** (in, 2026-12-02): the app's margin group triggered with the event groups at a press and then reset, in the kill switch's one loop,
     through main's key service, naming the app's subaccount (142a; from the order client's review, 2026-11-30: each trigger names
     its group's own account, since a `not-found` holds only for the account named, and after a reset that came back `unknown`, the
     group is triggered again); reset with the others at each start; a trip of its own running a press;
   - **6-2, the core,** in two parts (152a). **6-2a, the press and the start:** a sweep of the app's resting perps orders at a press
     (143a), reusing the start-up's rounds; each open position's stop read when a press ends, and set again or closed at once (144a); at
     the start, an open position in the app's subaccount with no active stop closed at once, as a refused stop is (decision 51's 140a);
     an entry refused for the margin group's limit running a press (150a). **6-2b, resting entries in the core:** the margin feed's
     silence checked in the gateway's `feedLive` ([perps-gateway.md](perps-gateway.md), "5e-2"); resting entries, which lift decision
     46's takes only (145a), each with the whole-position stop at its first fill (146a); the core's messages to place, list and cancel
     one;
   - **6-3, the ticket:** Place, a resting limit entry, and the app's resting entries with Cancel (145a);
   - the exit triggers left in place;
   - **step 6's production check** (147a): a far resting long placed and cancelled by Cancel; another swept by a press, the margin group
     triggered and reset; a take with its stop, then a press, the stop still active; the owner's Close.

   **Closing every position** is a separate command the owner presses (decision 15). Kalshi's account-wide cancel-all is not used: it
   would cancel another app's margin orders too.
7. **The ledger for perps:** fills, fees and funding payments from the records' start (decision 7), and positions, for the P&L the
   account panel shows.
8. **From the chart:** a long or short position tool ([parity.md](parity.md)) and its actions:
   - entry, stop and target lines, sent as one intent (a pure module with its own tests);
   - the stop changed to a trailing one;
   - the position's Close.

   Playwright against the fake core.
9. **The production checks (the gate):** at the minimum quantity, on cross margin in the app's subaccount (decision 49):
   - a position opened from the chart with a Kalshi-held stop;
   - the stop changed to a trailing one;
   - the kill switch cancelling a resting perps order and leaving the stop;
   - the position closed.

   Each check comes with its exact orders and worst case, approved by the owner.

## What the owner does by hand

- Starts each phase.
- Sets up improvedbroccoli's read key and money key at the cut-over.
- Moves cash to the margin balance, by hand on Kalshi's site while the API can't (the perps phase, step 1).
- Approves each production check with its exact orders and worst-case cost.
- Approves every commit on a guarded path.

## Testing and process

Carried from fluffyfiesta's plan as it stands. The money path gets a behaviour test for every decision, limit and fail-closed branch, and the
only mutation tests; everything else gets tests of what the owner would notice. The working rules are in [CLAUDE.md](../CLAUDE.md).

| Code | Tests | Review before commit |
|---|---|---|
| The order path, the gateway, exit triggers, and anything that turns a chart action into an order | Unit and replay tests against the simulated Kalshi; mutation tests; production checks | Fresh-eyes, at xhigh effort; the owner approves each commit |
| Bars, timeframes, indicators and drawings | Unit tests against reference values | A batched review |
| The chart page, the panels, layouts | Playwright against the fake core | A batched review |
