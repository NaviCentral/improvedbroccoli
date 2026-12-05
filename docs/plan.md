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
3. **TradingView parity**, in slices the owner orders (decision 57; [parity.md](parity.md) maps them, preliminary): drawing tools,
   chart types, templates and saved layouts, multi-chart and compare, alerts on drawings and indicators.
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
| **The cut** (decision 53; started and done 2026-12-02; in detail below) | No order code left: nothing in the tree sends, changes, cancels, groups or kills an order, moves money or holds a trading key; the read-only key, the chart, the data and the stores work as before; typecheck, the suite, Playwright, the links, stand-alone, the guarded check and the mutation static check pass; the packaged app starts on the primary workstation, Kusanagi since decision 56, and shows a chart (passed 2026-12-03) |
| **The chart-first window** (2026-12-02 to 12-03; decision 54; in brief below) | The owner opens the app to a perps chart filling the window, switches symbol and timeframe from the top bar, sees their Kalshi position on it, and pops the side panel out to the second screen (passed 2026-12-03) |
| **Detection** (2026-12-03 to 12-04; decision 55; in brief below) | The owner enables a detector and sees its hits marked as new bars arrive; picks one by hand and sees every hit in view; a replay of a recording marks the same hits live and after the fact (passed 2026-12-04) |
| **Parity** (started by the owner on 2026-12-04; decisions 57 to 60; in detail below), one slice at a time | The owner tries each slice and approves |
| **The server** (decision 16, its data half): a local server on a Windows 11 x64 box, thin clients on any OS | From a client on another PC, through the box: the chart with its detections, live |
| **Later**, one line each | Event contracts beyond what is carried, with YES shown by default (decision 17); news: headlines and each publisher's own summary line from approved feeds, listed and marked on the chart, with no language model (decision 23) |

### The cut (done 2026-12-02)

Seven commits (the record under decision 53 in [decisions.md](decisions.md), with 165a): the perps path, the event order path end to
end, the desktop app's kill switch and trading key, the key library down to one key, the scaffolding, and the ledger's order half. About
165,000 lines went; the suite is 8,700 tests, Playwright 190. The last gate step, the packaged app started on Kusanagi (decision 56), passed on 2026-12-03.

### The chart-first window (done 2026-12-03)

Decision 54's shape, in seven steps (the cut's debts; the perp tab and the event tab chart-first; the side panel across tabs, with the
perps account read and its positions on their charts; the pop-out; the gate, passed by the owner on 2026-12-03; the resizable sections).
What the screen is now is [screen.md](screen.md); the steps' checks are in [checkpoints.md](checkpoints.md).

### The detection phase (done 2026-12-04)

Decision 55's shape, in ten steps: the leftovers; the indicator frame; six indicators against published worked examples; the detector
frame, its Auto, Alert and Show, and the candlestick patterns; swing structure; support and resistance; trendlines and channels;
divergences; squeezes and range breakouts; the gate, passed by the owner on 2026-12-04. On the way: a favorite star on perps, a perp
chart's forming candle, the simulated Kalshi's four drill perps, each tab's detector switches its own, and a new tab at the interval
of the tab viewed last. What the screen is now is [screen.md](screen.md) ("The indicators", "The detectors"); the steps' checks are
in [checkpoints.md](checkpoints.md).

### The parity phase, in detail (started by the owner on 2026-12-04)

What it proves: the owner works the chart as they would TradingView's, slice by slice, in the order they set. Its shape is decision 57:
the slices in order (175a): drawing tools with alerts; the rest of the indicators (VWAP and anchored VWAP, and perps' own: open
interest, funding, the premium index, the marks as lines), with alerts on indicators; chart types; layouts (multi-chart, sync, saved
layouts and indicator templates); compare, and the perps watchlist and screener; later, replay, the object tree and drawing templates.
Each slice ends at its gate: the owner tries it and approves. This plan details the slice in progress. Each step is its own commit (or
a few), with Playwright against the fake core and the batched review; the drawings' geometry and the alerts' conditions are pure, with
their own tests (the testing table below).

**Slice 1: drawing tools, with alerts** (176a to 179a; done 2026-12-04). In six steps:
- **the drawing frame:** a pure model (`packages/ui/src/drawing/`) and one series primitive on both charts; the tools' column down the
  chart's left edge; each instrument's drawings kept by the core in `drawings-store.ts`, a guarded path, with 24 mutation entries;
- **editing:** select, drag, Delete, undo and redo;
- **the rest of the first set:** the horizontal ray, the ray, the vertical line, the parallel channel, the Fibonacci retracement (the
  classic seven levels, TradingView's default set unverified), the rectangle, text and the measure;
- **magnet, lock and hide;**
- **alerts on drawings and prices:** TradingView's conditions and triggers, kept with the drawings, run in the page on every open tab,
  a hidden tab reading on for them. One set in an event market's NO view has its price and way turned over. The dialog starts
  interrupting. A trend line, a ray drawn back or a channel is read on to the right past its last point (the owner's choice at the
  gate); a rectangle only within its span;
- **the gate,** passed by the owner on 2026-12-04 ("gate run is fine").

Left for later: the popped-out panel has no Alerts section; an undo brings a drawing back without its alerts; two charts of one
instrument (the layouts slice) will need their lists kept in step. What the screen is now is [screen.md](screen.md) ("The drawings");
the steps' checks are in [checkpoints.md](checkpoints.md).

**Slice 2: the rest of the indicators, with alerts on indicators** (175a; decision 58, 181a to 186a; done 2026-12-04). In the owner's
order:
- **alerts on indicators** (186a): the bell on a legend line; kept with the instrument's alerts with the indicator's inputs, interval
  and view; run on that interval's bars whatever the chart shows, the chart's own or the page's reads of them;
- **VWAP** (182a): hlc3 from New York's midnight on both kinds of market (187a corrected 182a's fact), one pair of bands (TradingView's
  three, with multipliers its page doesn't give, left out);
- **anchored VWAP** (183a): a drawing of one click, kept with the drawings; no alert on it yet;
- **open interest**, on both kinds of market; **the funding rate**, a perp's, from Kalshi's 8-hourly fundings; **the premium index**
  (184a), a perp's, on 1m and 5m over 6 hours; **the marks and the index as lines** (185a), by chips in the perp's top bar;
- **two batched reviews,** their fixes made; a 1m chart's first read back to New York's midnight, its view the newest 400 bars (188b);
- **the gate,** passed by the owner on 2026-12-04 ("consider the gate passed").

What the screen is now is [screen.md](screen.md) ("Alerts on an indicator", the indicators, "The perp tab"); the steps' checks are in
[checkpoints.md](checkpoints.md).

**Slice 3: chart types** (175a; decision 59, 189a to 192a; done 2026-12-05). TradingView's thirteen time-based types, a select in each
top bar, the tab's own as its interval (190a), on both kinds of market (192a): the candle series stays under every type, see-through
under the others, with all that rests on it (the drawings, the marks, the price lines, the axis's range), and a display series of the
type draws just under it (`chart-type.ts`, `display-series.ts`; the HLC area, volume candles and high-low custom series of the app's
own); indicators, detectors, alerts and the magnet read the real bars (191a; Heikin Ashi computed, pure). Its batched review's fixes
made (the type was drawn over all that rests on the candles). The gate, passed by the owner on 2026-12-05 ("all good proceed"). The
price-based types later (189a). What the screen is now is [screen.md](screen.md) ("The chart type"); the steps' checks are in
[checkpoints.md](checkpoints.md).

**Slice 4: layouts** (175a; its shape is decision 60, 193a to 199a). In steps:
1. **One instrument in two tabs:** a tab duplicated (its instrument, interval, chart type, indicators; not its detectors' switches,
   each tab's its own), the workspace keeping two tabs of one instrument (the protocol's read no longer dropping a repeat; a pick of an
   open instrument still going to its first tab); the instrument's drawings and alerts held once in the page and shared by every tab
   showing it (198a: one read, one save, a change shown in all); the hidden-tab watch counted per tab; a detector switched on where
   another tab of the instrument at that interval has it told so (199a).
   **The first part is in** (2026-12-05): the page's one copy of each instrument's drawings and alerts (`instrument-drawings.ts`:
   read once for the first chart showing it, a change kept there told to every chart showing it and saved once, let go with the last
   chart), the drawings hook watching it instead of reading for itself; the hidden-tab watch counted per chart (`holdAlertWatch`). **The
   second part is in** (2026-12-05): Duplicate tab by a tab's right-click (`duplicateTab`), two tabs of one instrument kept (the
   protocol's read and the workspace's no longer dropping a repeat), their labels adding their intervals (`twinIds`), the Detections
   section's "on in another tab" (`alsoAnnounced`).
2. **The grid** (193a, 194a): the layout's shape (one; two side by side or stacked; three; four) and the tabs in its cells, chosen from
   the open tabs; the cell last clicked the active tab, the side panel its; kept with the workspace.
   **In** (2026-12-05): the strip's layout menu; the grid's state in the workspace model (`withGrid`, kept true at every change: a tab
   opened takes an empty cell, else a tab picked takes the cell of the one in view, a cell freed takes the most recent tab not shown);
   a press in a cell makes its tab the one in view; the Account tab shown alone; an empty cell's note; the shape and the cells' tabs (as
   indexes) saved with the workspace and read leniently (`gridOf`).
3. **Sync** (195a): crosshair and date range across the tabs in the grid, each a switch, off to start.
   **In** (2026-12-05): the layout menu's Sync group (Crosshair, Date range), kept with the workspace while on; the page's hub
   (`chart-sync.ts`) that the charts in view join (`ChartSync.ts`). The crosshair shows on each other chart at the bar holding its time,
   at its price on the same instrument and view, else at that bar's close; a scroll or zoom of the owner's own shows the same span of
   time on the others (TradingView's date range sync), each reading what it lacks of it as the owner's own scroll would.
4. **Saved layouts and indicator templates** (196a, 197a): named, kept in the workspace file; a layout reopens its tabs in its grid,
   the open ones staying; a template replaces a tab's indicators.
   **The saved layouts are in** (2026-12-05): the layout menu's Saved layouts group (each to open, Save layout… by name, Delete a
   layout with a question); a layout holds its shape and its cells' tabs without their detectors, at most 20, a name used again
   replacing it; opening one reuses an open tab showing the same chart (instrument, interval, type and indicators) and opens the rest,
   or opens nothing and says so when they don't fit under the cap. **The indicator templates are in** (2026-12-05): each top bar's
   Templates menu beside Indicators (apply one, Save indicators as template… by name, Delete a template with a question); a template
   picked replaces the tab's indicators (`fromTemplate`: ids from 1, a perp's own left out on an event market's chart); at most 20, a
   name used again replacing it.
   **The batched review of steps 1 to 4 is in** (2026-12-05), its fixes made but one: the core's workspace store handed the page a
   copy without the grid, the sync switches, the layouts and the templates, so none survived a restart; its fix (the store copying
   the workspace whole) is a guarded change, waiting for the owner. Whether each alert of an instrument open in two tabs fires once,
   not once a tab, is put to the owner.
5. **The slice's gate:** the owner shows one perp at three intervals in a grid, draws on one and sees it on the others, syncs the
   crosshair and the scroll, saves the layout and reopens it, and applies an indicator template.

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
