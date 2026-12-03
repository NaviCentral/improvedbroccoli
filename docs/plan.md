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
| **The chart-first window** (started by the owner on 2026-12-02; in detail below) | The owner opens the app to a perps chart filling the window, switches symbol and timeframe from the top bar, sees their Kalshi position on it, and pops the side panel out to the second screen |
| **Detection** | The owner enables a detector and sees its hits marked as new bars arrive; picks one by hand and sees every hit in view; a replay of a recording marks the same hits live and after the fact |
| **Parity**, one slice at a time | The owner tries each slice and approves |
| **The server** (decision 16, its data half): a local server on a Windows 11 x64 box, thin clients on any OS | From a client on another PC, through the box: the chart with its detections, live |
| **Later**, one line each | Event contracts beyond what is carried, with YES shown by default (decision 17); news: headlines and each publisher's own summary line from approved feeds, listed and marked on the chart, with no language model (decision 23) |

### The cut (done 2026-12-02)

Seven commits (the record under decision 53 in [decisions.md](decisions.md), with 165a): the perps path, the event order path end to
end, the desktop app's kill switch and trading key, the key library down to one key, the scaffolding, and the ledger's order half. About
165,000 lines went; the suite is 8,700 tests, Playwright 190. One gate step is the owner's: the packaged app started on tara.

### The chart-first window, in detail (started by the owner on 2026-12-02)

What it proves: the owner trades on Kalshi's site with improvedbroccoli's chart beside it. A chart fills the window; the symbol and the
timeframes sit in a top bar; a narrow side panel holds the favorites, the account's positions and resting orders (read-only) and the
detections to come; the panel pops out to the second screen while the chart stays. Each step is its own commit, with Playwright against
the fake core and the batched review; the layout's state (which panel sections are open, their sizes) is a pure model with its own
tests, saved with the workspace. Whether the panel is popped out, and where its window is, are main's, kept in a file of its own (step 4:
window placement is the desktop's, and the workspace's store is a guarded path the step didn't need).

0. **Debts from the cut:** behaviour tests of the core's ledger wiring (they went with the order tests), and a mutation script for the
   key library (a guarded path without one).
1. **The chart-first perp tab:** the chart fills the tab; the header's figures (last, the marks, the index, funding, leverage, open
   interest) move into a top bar with the symbol and the timeframes; the book becomes a side-panel section.
2. **The chart-first event tab:** Candles fill the tab; Outcomes (the ladder, the grid or the one-row table, where a market is picked),
   the Book and This event become side-panel sections.
3. **The side panel across tabs:** the favorites (out of the toolbar's dropdown), the account (positions and resting orders, the tab's
   markets first; it replaces the event tab's This event), and a Detections section that says no detector is enabled yet, after the
   tab's own sections and on every tab (the Account section not on the Account tab, which is the account); a fresh start opens the first
   open perp Kalshi lists (a `perp-list` read; the saved workspace wins when there is one). The search stays in the window's toolbar,
   already the top bar above the tabs: one per tab would only repeat it.
   **3b. The perps account** (the owner's "all as recommended", 2026-12-02, on finding that the cut left the perps account unread): the
   account view reads the perps positions and balance beside the rest; they show in the Account section (with one balance line) and on
   the Account tab, and each position is a line at its entry on its perp's chart, which the gate's "sees their Kalshi position on it"
   needs. With it, main deletes the order path's leftover files at each start. Its follow-ups (the owner's "all as recommended", the same
   day): the perps account's resting orders in the one Resting orders list; the perps reads nothing used, cut; the event grid's default
   columns Outcome, Bid, Ask and Last, the rest chosen in Settings, so it fits the side panel.
4. **The pop-out:** the side panel in a second window (Electron, the same page in its panel mode, named so main can raise it; its own
   port to the core), the main window keeping the chart; closing the pop-out docks the panel back; both windows follow one workspace.
   As built: the core keeps one data channel per window (the owner approved core-control.ts for it, 2026-12-02); the two pages share
   the workspace over a BroadcastChannel, the main window saving it; the pop-out opens on the other screen and again where it was.
5. **The gate** (the table above), tried by the owner: **passed on 2026-12-03.** In a simulated run the pop-out follows the main window, a
   strike picked in it moves the main window's chart, and it reopens where it was left; in production the app opened on a perp's chart
   filling the window, the timeframe switched from the top bar, and the owner's position showed on the chart and in the Account section.
   With one screen on tara, the pop-out opened on that screen.
6. **Resizable sections** (the owner's note and "as recommended", 2026-12-03; done): the separator under an open section drags up and down
   to move height between it and the next, the shares kept by section id with the panel's state in the workspace; a double-click puts
   both back. The owner approved the workspace's store (`workspace-store.ts`, a guarded path) for its commit.

The phase's shape is decision 54 (the tabs kept and made chart-first, the pop-out as a second window of the same page, a fresh start on a
perps chart); what else it raises is put to the owner as it comes.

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
