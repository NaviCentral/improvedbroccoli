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
| **Cut-over** (started by the owner on 2026-11-30; its gate complete that day; in detail below) | Before it: improvedbroccoli's records start at 2026-01-01 (decision 7), the recorder keeps a watched instrument's trades and book snapshots for a rolling hour (decisions 18 and 21), and the raw recorder keeps seven days of files (decision 21). In production, with improvedbroccoli's own new key pair, fluffyfiesta running beside it: a far post-only order placed and cancelled; the kill switch cancelling improvedbroccoli's resting orders and leaving fluffyfiesta's; a 1-contract round trip from the chart |
| **The perps money path**, the primary use (decisions 12, 14 and 15) | In production, at the minimum quantity on isolated margin: a position opened from the chart with a Kalshi-held stop, the stop changed to a trailing one, the kill switch cancelling a resting perps order and leaving the stop, and the position closed. Its limits are the owner's decision at the phase's start (fluffyfiesta's decision 10) |
| **The server** (decision 16) | In production, from a client on another PC, through the box: a minimum-size perps position opened and closed; with the client's link cut, the box stops trading and the position's stop stays on Kalshi |
| **The chart-first window** | The owner opens and closes a minimum-size perps position from the popped-out window on the second screen, with the main window open |
| **Parity**, one slice at a time, indicators first (decision 20; [parity.md](parity.md) maps them, preliminary) | The owner tries each slice and approves |
| **Later**, one line each | Event contracts beyond what is carried, with YES shown by default (decision 17); news: headlines and each publisher's own summary line from approved feeds, listed and marked on the chart, with no language model (decision 23) |

### The cut-over, in detail (started by the owner on 2026-11-30)

What it proves: improvedbroccoli trades on its own keys, beside fluffyfiesta, with the carried money path. Its gate is the Cut-over row
above. Each step is its own commit or commits. A money-path step gets the review the table under "Testing and process" sets, and the
owner approves each commit on a guarded path.

1. **Records from 2026 only** (decisions 7 and 25). The records backfill (`packages/core/src/ledger/backfill.ts`) reads every fill from the
   account's first, and the market records those fills name. It reads nothing from before 2026-01-01 instead, at the records' own year
   boundary: the clock `records-year.ts` uses, checked first (US Eastern: 2026-01-01T05:00:00Z). The hourly records reader
   (`account-records.ts`) is bounded at the same start (decision 25): with an empty ledger it would read every settlement and credit since
   the account opened, and its other four lists in full. The fill catch-up (`fill-catchup.ts`) is bounded at the same start too
   (decision 25, the owner's 3a): after a backfill and before its first stored mark, it would read from the local midnight of the
   earliest fill's day, which can be in 2025. This is the money path (the ledger):
   behaviour tests for the boundary, a fresh-eyes review at xhigh, mutation entries, and the owner's approval. *Done (2026-11-30):
   `ledger/records-start.ts`, two fresh-eyes reviews, `tools/mutation/mutate-records-start.py` (16 entries, all caught).*
2. **The recorders keep little** (decisions 18 and 21). A watched instrument's trades and book snapshots are kept for a rolling
   60 minutes, and the raw feed's files for seven days, public and private, one day's file deleted at a time. Main's own raw recorder of
   the kill switch's order-group calls is left out (the owner's 5a, 2026-11-30): it isn't the feed, and it is on the kill switch's path.
   These are guarded (the storage, the recorders): unit tests, a batched review, and the owner's approval of each commit. *Done
   (2026-11-30): the recorder's `DEFAULT_RETENTION` is the rolling hour, cleaned up every minute; the raw recorder keeps seven days. The
   snapshot-thinning code and the settings file's three day fields stay, unused (the owner's 7a).*
3. **The workstation for the checks.** It's the PC that holds improvedbroccoli's keys and runs the production checks, set up by
   [workstation-setup.md](workstation-setup.md). The keys are bound to the PC that made them (Electron's `safeStorage`), so they're made
   on it. *Decided (decision 24): the next workstation, Windows 11 x64, which becomes the primary workstation. It is tara (decision 26),
   set up on 2026-11-30.*
4. **The run sheet,** in [cutover.md](cutover.md), as improvedbroccoli's own section, before fluffyfiesta's history. It holds:
   - real open markets from Kalshi's public data, each with a fallback;
   - each check's exact orders and its worst case;
   - the headroom;
   - fluffyfiesta's far resting order for check B.

   The owner approves it before the day. *Done (2026-11-30): the markets read that day at 05:46 UTC and again
   at 16:37 UTC, a worst case of $0.47 in all.*
5. **On the day:**
   - **The keys:** a one-off full-access key made on Kalshi's site sets up "improvedbroccoli read" and "improvedbroccoli trading" in the
     app, and the owner then deletes it on the site.
   - **Before trading:** improvedbroccoli's own order groups on shards 0, 2 and 3; the re-arm; production orders on, and the caps lifted
     for the run.
   - **The checks:**
     - A: a far post-only order placed and cancelled.
     - B: one far order of improvedbroccoli's and one of fluffyfiesta's rest; improvedbroccoli's kill switch cancels its own and leaves
       fluffyfiesta's; then the re-arm.
     - C: a 1-contract round trip from the chart.
   - **Afterwards:** the caps restored and production orders off; fluffyfiesta's far order cancelled in fluffyfiesta.

   *Run by the owner on 2026-11-30. The gate was accepted without the kill switch leaving fluffyfiesta's order and the round trip's
   Close tried in production (decision 27), and no production check involves fluffyfiesta from now on.*
6. **The gate's record:** the results and log evidence only, in [cutover.md](cutover.md), and a checkpoint before the gate (CLAUDE.md).
   *Done (2026-11-30): [cutover.md](cutover.md), "The run of 2026-11-30", and [checkpoints.md](checkpoints.md).*
7. **A `failed` transfer ends the move** (decision 28), before improvedbroccoli next moves cash. This is the money path (funding):
   behaviour tests, the simulated Kalshi's failed path, mutation entries, a fresh-eyes review at xhigh, and the owner's approval. No
   production check can show it. *Done (2026-11-30), with the floor's 60 s hold after a failed move (the owner's 18a) and the waiting
   order refused as Kalshi's refusal (19a).*
8. **The key setup deletes the one-off key** (decision 29). Guarded (the keys): tests, a fresh-eyes review, the owner's approval, and
   its production check, a key setup on tara with a new one-off key. *Done (2026-11-30); against the simulated Kalshi the throwaway
   key is kept. Its production check passed that day: a full-access key may delete itself ([cutover.md](cutover.md), "Step 8's
   production check").*

After steps 7 and 8 the cut-over's gate is complete (the owner, 2026-11-30). *Complete (2026-11-30).*

## What the owner does by hand

- Starts each phase.
- Sets up improvedbroccoli's read key and money key at the cut-over.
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
