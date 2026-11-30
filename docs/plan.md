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
3. **Perps orders first** (decision 12): they are the primary use. Event contracts stay as fluffyfiesta reads and trades them.

**Non-goals**

- Sharing code with fluffyfiesta (decision 8): money-path fixes are carried by hand.
- Synthetic options (decision 11): the payoff preview's legs are never placed as a package.
- Running unattended, or on any platform but Windows 11 x64.

## Phases

| Phase | Gate |
|---|---|
| **The import** (2026-11-29, at the owner's word) | Against the simulated Kalshi: the carried typecheck, unit tests, Playwright suite, docs links, stand-alone check and mutation scripts' static check pass, and the pre-push hook lets the first push through. No order reaches Kalshi |
| **Cut-over** | Before it: improvedbroccoli's records start at 2026-01-01 (decision 7). In production, with improvedbroccoli's own new key pair, fluffyfiesta running beside it: a far post-only order placed and cancelled; the kill switch cancelling improvedbroccoli's resting orders and leaving fluffyfiesta's; a 1-contract round trip from the chart |
| **Perps orders**, the primary use (decision 12) | Open with the owner (2026-11-29): its place in this order, which repo builds it, its gate and its limits (fluffyfiesta's decision 10) |
| **The chart-first window** | The owner places and closes a 1-contract round trip from the popped-out window on the second screen, with the main window open |
| **Parity**, one slice at a time | The owner tries each slice and approves |
| **Later**, one line each | News |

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
