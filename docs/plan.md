# improvedbroccoli: a TradingView-like chart of Kalshi's markets, with detection

## Summary

improvedbroccoli is fluffyfiesta forked on 2026-11-29 ([decisions.md](decisions.md), decisions 1 and 3). From 2026-12-02 it places no
orders (decision 53): it is a chart of Kalshi's event contracts and perpetuals, built toward TradingView parity, with a detection engine
that finds technical patterns and shows them as they happen or on demand. The owner trades on their brokerage, Kalshi's own site today.
The money path it carried and built (fluffyfiesta's event orders, then the perps path through step 6-2a) is history, cut by this plan's
first phase.

This plan details only the current phase; later phases get one line each. The owner starts each phase, and approving this plan isn't a
start. Each phase has a gate and no time box.

## Why

1. **Order entry ate the chart's time.** fluffyfiesta's plan said chart features before orders had failed three times, so improvedbroccoli
   started from a working money path. The perps path then took the three days after the cut-over, 25,000 source lines and twice that in
   tests, with the chart-first window not begun. The owner's goal is the chart (decision 53), and Kalshi's own site is enough for a hand
   trader's orders. The order code goes, so no rule, review tier or check guards it any more.
2. **"Copying screens copies their way of working."** Parity of function, built on Lightweight Charts and this app's own pure modules; not
   TradingView's code, assets, name or logo. TradingView's own charting library isn't licensed for private use (KVoo's research).
3. **Logic grows inside views unless it's kept out.** Bars, indicators, detectors, drawings and layouts are pure modules with their own
   tests; a component draws what they return.
4. **Tests follow what a wrong answer costs.** A detector that marks a pattern that isn't there, or misses one, misleads a trade the owner
   makes by hand, so detectors are tested against reference values and hand-marked recordings. The keys, the stores, the recorder and the
   ledger keep the heavier review. The screens get Playwright and batched reviews.

## Goals and non-goals

**Goals**

1. **The chart-first window.** The chart fills the window, with a top bar holding the symbol and the timeframes; a narrow side panel holds
   favorites, the account's positions (read-only) and the detections; the panel pops out to a second screen while the main window stays open.
2. **Detection** (decision 53), beyond moving averages:
   - indicators as overlays and panes (moving averages, RSI, MACD, Bollinger bands, ATR, volume);
   - candlestick patterns (engulfing, hammer, doji families, stars);
   - swing structure: swing highs and lows, higher highs and lows, double tops and bottoms, head and shoulders;
   - support and resistance from swing points, and their breaks;
   - trendlines and channels, and their breaks;
   - divergences between price and RSI or MACD;
   - volatility squeezes and range breakouts.

   Two modes: **automatic**, where each new bar runs the enabled detectors and a hit is marked on the chart and announced as it happens;
   and **manual**, where the owner picks a detector and every hit in the visible range is marked.
3. **TradingView parity**, in slices the owner orders ([parity.md](parity.md) maps them, preliminary): drawing tools, chart types, templates
   and saved layouts, multi-chart and compare, alerts on drawings and indicators.
4. **The account's overlays, read-only:** positions, fills and Kalshi-held stops on the chart, from the read-only key (160a). Event
   contracts show YES by default (decision 17).

**Non-goals**

- **Orders of any kind** (decision 53): nothing in the app places, changes or cancels an order, moves money or holds a key that can.
- Sharing code with fluffyfiesta (decision 8).
- Synthetic options (decision 11).
- News with a language model (decision 23).

## Phases

| Phase | Gate |
|---|---|
| **The import** (2026-11-29) and **the cut-over** (2026-11-30): history, in [import.md](import.md) and [cutover.md](cutover.md) | Passed |
| **The perps money path** (2026-11-30 to 12-02, through step 6-2a; history, in [perps-gateway.md](perps-gateway.md) and [perps-checks.md](perps-checks.md)) | Ended by decision 53 |
| **The cut** (decision 53; started and done 2026-12-02, apart from the owner's packaged start; in detail below) | No order code left: nothing in the tree sends, changes, cancels, groups or kills an order, moves money or holds a trading key; the read-only key, the chart, the data and the stores work as before; typecheck, the suite, Playwright, the links, stand-alone, the guarded check and the mutation static check pass; the packaged app starts on tara and shows a chart |
| **The chart-first window** | The owner opens the app to a perps chart filling the window, switches symbol and timeframe from the top bar, sees their Kalshi position on it, and pops the side panel out to the second screen |
| **Detection** | The owner enables a detector and sees its hits marked as new bars arrive; picks one by hand and sees every hit in view; a replay of a recording marks the same hits live and after the fact |
| **Parity**, one slice at a time | The owner tries each slice and approves |
| **The server** (decision 16, its data half): a local server on a Windows 11 x64 box, thin clients on any OS | From a client on another PC, through the box: the chart with its detections, live |
| **Later**, one line each | Event contracts beyond what is carried, with YES shown by default (decision 17); news: headlines and each publisher's own summary line from approved feeds, listed and marked on the chart, with no language model (decision 23) |

### The cut, in detail (started by the owner on 2026-12-02)

What it proves: the tree holds no order code, and what remains works. One slice per package, each its own commit, each green
(typecheck, the full suite, Playwright against the fake core), in this order (164a). Each slice reports what it deleted and what it
left unused; the owner's blanket approval for 159 to 164 is each commit's `Owner-approved` line. The owner's word: aggressive; what the
cut leaves awkward is refactored, not stubbed.

1. **Perps:** `packages/core/src/perps/**` (the gateway, the closer, the keeper, the start-up, the bare-position check, the side, the
   limits, the subaccount transfer, the account check), the margin order client (`kalshi/orders-margin.ts` and the write side of
   `margin-client.ts`), the perps side of `core-control.ts` and the data channel, the perps ticket (`ui/perp/PerpsTicket*`,
   `perps-ticket-*`), their tests, replay harness parts and mutation scripts (`mutate-perps-*`, `mutate-core-perps`). Kept: the signed
   margin reads (`kalshi/margin-account.ts`: positions, exit triggers), the margin feed's private side, perp bars and the perp chart.
2. **The event order path in the core:** `gateway/**`, `order-group/**`, `kill-switch/**`, `ticket/**`, the account panel's Cancel,
   `kalshi/orders*.ts`, the priority writer, the trading keys, the trading lock, the error alarm, the sweep, their parts of
   `core-control.ts`, `core-main.ts` and the data channel (which then carry only reads, stores, the feed and settings).
3. **Main:** the kill switch, the order groups and their files, the state file, the hotkey, the tray's kill-switch parts, the raw recorder
   of group calls, the trading key's setup in the key service and the key panel's trading-key actions, the funding manager (161a).
4. **The UI:** the ticket, one-click orders, the chart's order handles, the ladder's orders, the event tab's ticket, the kill switch,
   the order-groups, trading-lock and caps markers, the request client, the account panel's Cancel. Kept: the position and fill lines.
5. **The protocol and the fake core:** the order intents, replies and simulated fills; their Playwright specs.
6. **The scaffolding:** the mutation scripts of the cut code, `guarded-paths.txt` reduced to the keys, the stores, the recorder, the ledger,
   the packaged protections and the checks; the money path's docs marked as history at their top; [parity.md](parity.md) with its order
   sections marked as not built; `docs/open-items.md` pruned.

*Done 2026-12-02, in six commits (the record under decision 53 in [decisions.md](decisions.md)): slices 1 to 3 as above with the UI, the
protocol and the fake core taken with each path, a slice 3b for the key library, and slice 6. Of the gate, one step is the owner's: the
packaged app started on tara.*

Then the owner starts the chart-first window.

**The ledger's order half** (`order-tracker`, `audit-writer`, `order-steps`, `order-events`, `order-cost`, the committed-order types,
the account view's "own vs elsewhere" split) is unwired and compiling, pending the owner's decision 165: cut it, keep the ledger whole
until the chart phase, or cut the ledger and the track record. The fills, lots, P&L, records and exports stay in every case.

## What the owner does by hand

- Starts each phase.
- Trades on their brokerage.
- Sets up improvedbroccoli's read-only key on the PC that uses it.
- Approves every commit on a guarded path, and every new dependency.

## Testing and process

The working rules are in [CLAUDE.md](../CLAUDE.md).

| Code | Tests | Review before commit |
|---|---|---|
| Detectors, indicators, bars, timeframes, drawings | Unit tests against reference values; hand-marked recordings (synthetic, in the repo); a replay of a recording agrees with the live run | A batched review |
| The keys, the stores, the recorder, the ledger (the guarded paths) | Unit tests; mutation tests | Fresh-eyes, at high effort; the owner approves each commit |
| The chart page, the panels, layouts | Playwright against the fake core | A batched review |
