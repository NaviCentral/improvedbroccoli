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
| **Parity** (started by the owner on 2026-12-04; decision 57; in detail below), one slice at a time | The owner tries each slice and approves |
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

**Slice 1: drawing tools, with alerts** (176a to 179a).

1. **The drawing frame, with the horizontal line and the trend line.** Pure drawing models in the chart's time and price (a perp's in
   the underlying's terms): each drawing's anchors, its geometry at the chart's scales, its hit test and its handles
   (`packages/ui/src/drawing/`, no React). One series primitive draws them on both charts, as the detectors' lines are drawn
   (`chart/DetectorLines.ts`). A toolbar down the chart's left edge, as TradingView's: the cursor, the horizontal line (Alt+H) and the
   trend line (Alt+T); a tool draws with one click (the horizontal line) or two (the trend line), then goes back to the cursor. A
   drawing belongs to its instrument (177a): it shows on every tab and at every interval showing the instrument. The core keeps each
   instrument's drawings in a store of their own (`drawings-store.ts`, a guarded path: each of its commits approved by the owner, with
   fresh-eyes review at high effort and mutation tests), read with the chart and written at each change, the message checked where it
   enters the core (decision 48). **In** (2026-12-04): an event market's drawings kept in its YES view's terms; a horizontal line's
   price on the price axis; the chart's clicks the page's own, since Lightweight Charts 5.3.0 drops a quick second click 5 px or
   more from the first; the store tells the page, as the workspace's does, when its file was damaged or gone and a backup was used
   (or none could be), until a save; the store's 18 mutation entries (`tools/mutation/mutate-drawings-store.py`) all caught. The owner
   approved this commit, and the slice's later commits to the store in advance (decision 57's note).
2. **Editing:** a click selects a drawing (its handles show); a drag moves it, or one of its anchors; Delete (or the selected
   drawing's ✕) removes it; Ctrl+Z and Ctrl+Y undo and redo the tab's drawing changes. **In** (2026-12-04): the remove button is the
   bin at the foot of the tools' column, as TradingView's; the chart's scrolling is off for a drag (`handleScroll.pressedMouseMove`);
   the pointer over a drawing a move cursor (the library's primitive hit test); the undo back to when the chart started showing the
   instrument, up to 100 changes.
3. **The rest of the first set:** the horizontal ray, the ray, the vertical line, the rectangle, the parallel channel, the Fibonacci
   retracement (TradingView's default levels), text, and a measure (the price and time between two points, not kept). **In**
   (2026-12-04; text and the measure last): text placed by a click, its words asked in a dialog and again at a double-click; the
   measure's box in the up or down colour with the change, its percent, the bars and the time, gone at the next click; TradingView's keys from its shortcut list (Alt+J, Alt+V, Alt+F); the channel in three clicks,
   its parallel through the third at an offset in price (its help page: level 1 "in relation to level 0 using price"), its middle
   dashed and its inside filled; the Fibonacci levels the classic seven, 1 at the first point and 0 at the second, since TradingView's
   help page names no default set (unverified); a rectangle's and a channel's inside takes the pointer too.
4. **Magnet, lock and hide:** the magnet puts an anchor on the nearest bar's open, high, low or close; a locked drawing doesn't move;
   all drawings hide, and show again. **In** (2026-12-04): the magnet TradingView's strong one (always on the nearest price), for
   anchors placed or dragged by themselves; a drawing dragged whole keeps its shape; a lock kept with the drawing (`locked`), its words
   not editable, its removal allowed; hiding by the eye or Ctrl+Alt+H (TradingView's), a drawing tool picked showing them again; the
   magnet and the hiding one switch each for every chart, kept in the page's storage.
5. **Alerts** (178a, 179a): on a drawing (from its toolbar) or on a price (from the chart's price scale), with TradingView's conditions
   that fit (crossing, crossing up, crossing down, greater than and less than a line; entering and exiting a channel or a rectangle),
   each once only or once per bar, on the bar's close or as it happens. They run in the page, on every open tab showing the instrument,
   a hidden tab reading on while it holds an alert, as it does with a detector on (169a), and are delivered as a detection is: a line
   in the side panel and a quiet alert, or an interrupting one where set (173a). Kept per instrument with the drawings. An Alerts list
   in the side panel: each alert, its state, edit and remove. The conditions are a pure module, tested on reference bars. **The
   keeping is in** (2026-12-04, its first half): an alert is on a drawing (by its id) or a price, with a condition its target takes
   (a line's for a price, a line or a ray; entering or exiting for a channel or a rectangle; none for the vertical line, the
   Fibonacci retracement or text), TradingView's triggers (only once, once per bar, once per bar close) and its interrupt; the core
   keeps each instrument's alerts with its drawings, checked against them (`parseAlerts`), an instrument with alerts only kept; the
   page saves them with every change, a removed drawing's going with it (an undo brings the drawing back, not its alerts). The store's
   mutation entries, 24, all caught; its review at high effort found nothing blocking (its test gap closed, `stopped` taken only on an
   only-once alert). For the layouts slice: two charts of one instrument would each save their whole lists, so a stale one could
   restore what the other changed; one tab shows an instrument today, so it can't happen yet. **The rest is in** (2026-12-04): the
   bell and the alert dialog (on the drawing selected when it takes alerts, else on a price), the tab's Alerts section (edit,
   remove), the alerts stepped at each reading of the chart (`alert-model.ts`: a line's value at a time, an area's span, the
   conditions, the triggers; the first reading only where the price is), delivered as a quiet or an interrupting alert on the tab,
   an only-once one stopped and saved, and a hidden tab reading on while its instrument has a live alert (`alert-watch.ts`). Not
   in the popped-out panel: its Alerts section is the chart's, and the pop-out draws none; a copy of its own there would be a second
   view of the instrument's lists, which the store's review warned of (to settle with the layouts slice's, or at the owner's ask).
   **The batched review of steps 4 and 5** (2026-12-04): its blocking finding fixed (an alert set in an event market's NO view kept
   its price turned over to the YES view's terms but not its way, so crossing up, crossing down, greater than and less than fired
   the other way: the dialog's answer is now taken in the view it was asked in, its way turned over too, and every alert is said in
   the view's terms, `viewedCondition`, `alertAnswer`, `alertWords`), with its others: hiding lets the selection go on every chart,
   not only the one hidden from; an alert on a drawing whose span ends before the latest bar is said not to fire (in the dialog and
   the list) and keeps no hidden tab reading (`canFire`), since whether TradingView reads such a line on past its end is unverified;
   an edited alert, or a new one on a removed one's id, restarts its once-per-bar (`restarted`); Remove takes the list as held, so it
   never undoes a stop just made; the watch isn't set for a new instrument on the last one's alerts. The readings and the stops moved
   to the pure module (`readingsOf`, `stoppedAfter`), tested; a Playwright test pins a hidden tab's alert firing.
   **The batched review of steps 1 to 3** (2026-12-04): its blocking finding fixed (a text's dialog left open while the event tab's
   market changed, from the popped-out panel, saved to the other market: the dialog now closes with the instrument, and its answer
   counts only on the instrument it was asked on and only for a text), with its three others (the drawing under way read from the
   page's own pointer moves, not the library's crosshair point, which is measured in whichever pane the pointer is over; the chart's
   scrolling given back however a drag ends; a drag only past 5 px) and its tests (a drawing made in the NO view, the measure's bars).
6. **The slice's gate:** the owner draws on a perp's chart and sees each drawing at every interval and after a restart, edits it, sets
   an alert on it and on a price, and sees each fire.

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
